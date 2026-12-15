//! Typed Connect boundary for Communications purpose-bound scheduled tasks.
use super::*;
use crate::purpose_contact as owner;
use proto::crm::communications::v2 as wire;

pub(super) struct PurposeContactV2Service {
    pub env: Arc<Env>,
    pub actor: access::Actor,
    pub request_id: String,
}
impl OwnedService for PurposeContactV2Service {
    const OWNER: &'static str = crm_communications::MODULE_ID;
}
impl PurposeContactV2Service {
    fn db(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::unavailable("PURPOSE_CONTACT_STORAGE_UNAVAILABLE"))
    }
    fn op<'a>(&'a self, key: &'a str) -> owner::Mutation<'a> {
        owner::Mutation {
            actor: &self.actor,
            key,
            request_id: &self.request_id,
        }
    }
    fn receipt(
        &self,
        saved: &owner::Receipt,
    ) -> std::result::Result<core_v2::MutationReceipt, ConnectError> {
        Ok(core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: saved.resource_version()?,
            replayed: saved.request_id != self.request_id,
            original_request_id: Some(saved.request_id.clone()),
            ..Default::default()
        })
    }
}
fn projection(row: owner::Row) -> std::result::Result<wire::PurposeContact, ConnectError> {
    use wire::PurposeContactStatus as S;
    let status = match row.state.as_str() {
        "queued" => S::PURPOSE_CONTACT_STATUS_QUEUED,
        "claimed" => S::PURPOSE_CONTACT_STATUS_CLAIMED,
        "completed" => S::PURPOSE_CONTACT_STATUS_COMPLETED,
        "denied" => S::PURPOSE_CONTACT_STATUS_DENIED,
        "cancelled" => S::PURPOSE_CONTACT_STATUS_CANCELLED,
        _ => return Err(ConnectError::unavailable("PURPOSE_CONTACT_STATE_INVALID")),
    };
    let version = row.resource_version()?;
    let due_at_unix_nanos = row.due()?;
    let notification_acknowledged = row.notification_acknowledged();
    Ok(wire::PurposeContact {
        intent_id: row.id,
        party_id: row.party_id,
        contact_point_id: row.contact_point_id,
        account_id: row.account_id,
        purpose: row.purpose,
        subject: row.subject,
        assignee_identity: row.assignee_identity,
        due_at_unix_nanos,
        status: status.into(),
        version,
        outcome_code: row.outcome_code,
        task_id: row.task_request_id.as_ref().map(|_| row.task_id),
        task_request_id: row.task_request_id,
        notification_acknowledged,
        ..Default::default()
    })
}
impl wire::PurposeContactService for PurposeContactV2Service {
    #[worker::send]
    async fn acknowledge_purpose_contact_notification(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::AcknowledgePurposeContactNotificationRequest>,
    ) -> ServiceResult<wire::AcknowledgePurposeContactNotificationResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::acknowledge_notification(
            &self.db()?,
            &self.op(&key),
            &input.intent_id,
            expected.ok_or_else(|| {
                ConnectError::invalid_argument("PURPOSE_CONTACT_VERSION_REQUIRED")
            })?,
        )
        .await?;
        RpcResponse::ok(wire::AcknowledgePurposeContactNotificationResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn queue_purpose_contact(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::QueuePurposeContactRequest>,
    ) -> ServiceResult<wire::QueuePurposeContactResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let saved = owner::queue(
            &self.db()?,
            &self.op(&key),
            owner::Input {
                id: input.intent_id,
                party_id: input.party_id,
                contact_point_id: input.contact_point_id,
                account_id: input.account_id,
                purpose: input.purpose,
                subject: input.subject,
                assignee_identity: input.assignee_identity,
                due_at: input.due_at_unix_nanos,
            },
        )
        .await?;
        RpcResponse::ok(wire::QueuePurposeContactResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn cancel_purpose_contact(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CancelPurposeContactRequest>,
    ) -> ServiceResult<wire::CancelPurposeContactResponse> {
        let input = req.to_owned_message();
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let saved = owner::cancel(
            &self.db()?,
            &self.op(&key),
            &input.intent_id,
            expected.ok_or_else(|| {
                ConnectError::invalid_argument("PURPOSE_CONTACT_VERSION_REQUIRED")
            })?,
        )
        .await?;
        RpcResponse::ok(wire::CancelPurposeContactResponse {
            receipt: Some(self.receipt(&saved)?).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_purpose_contact(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetPurposeContactRequest>,
    ) -> ServiceResult<wire::GetPurposeContactResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        if let Some(task_id) = input.task_id.as_deref() {
            if !input.intent_id.is_empty() || input.receipt_idempotency_key.is_some() {
                return Err(ConnectError::invalid_argument(
                    "PURPOSE_CONTACT_TASK_SELECTOR_INVALID",
                ));
            }
            let prepared = owner::prepared_by_task(&db, &self.actor.tenant, task_id).await?;
            let (intent, granted) = match prepared {
                Some((row, granted)) => (Some(projection(row)?), Some(granted)),
                None => (None, None),
            };
            return RpcResponse::ok(wire::GetPurposeContactResponse {
                intent: intent.into(),
                current_contact_granted: granted,
                ..Default::default()
            });
        }
        let row = owner::get(&db, &self.actor.tenant, &input.intent_id).await?;
        let mut confirmed = None;
        if let Some(key) = input.receipt_idempotency_key
            && let Some(saved) = owner::receipt(&db, &self.actor.tenant, &key).await?
            && saved.intent_id == input.intent_id
        {
            confirmed = Some(core_v2::MutationCommitEvidence {
                request_id: self.request_id.clone(),
                resource_version: saved.resource_version()?,
                original_request_id: saved.request_id,
                ..Default::default()
            });
        }
        RpcResponse::ok(wire::GetPurposeContactResponse {
            intent: Some(projection(row)?).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_purpose_contacts(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListPurposeContactsRequest>,
    ) -> ServiceResult<wire::ListPurposeContactsResponse> {
        let input = req.to_owned_message();
        let default_size = if input.personal_prepared_only { 12 } else { 50 };
        let (cursor, size) = input.page.as_option().map_or(("", default_size), |p| {
            (
                p.page_token.as_str(),
                if p.page_size == 0 {
                    default_size
                } else {
                    p.page_size
                },
            )
        });
        let db = self.db()?;
        let (rows, next) = if input.personal_prepared_only {
            if input.party_id.is_some() {
                return Err(ConnectError::invalid_argument(
                    "PURPOSE_CONTACT_PERSONAL_SELECTOR_INVALID",
                ));
            }
            owner::personal_prepared(&db, &self.actor, cursor, size).await?
        } else {
            owner::list(
                &db,
                &self.actor.tenant,
                input.party_id.as_deref(),
                cursor,
                size,
            )
            .await?
        };
        let intents = rows
            .into_iter()
            .map(projection)
            .collect::<std::result::Result<Vec<_>, ConnectError>>()?;
        RpcResponse::ok(wire::ListPurposeContactsResponse {
            intents,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
}
