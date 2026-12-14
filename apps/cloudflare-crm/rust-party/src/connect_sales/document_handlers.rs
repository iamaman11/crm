//! Typed Connect adapter for the commercial document register.
use super::*;
use crate::documents as owner;
use crm_documents::circulation::{
    ArtifactPolicy, Change as DeliveryChange, Delivery, EvidenceOrigin, Observation, SignatureState,
};
use crm_documents::{Document, Kind, PartyDetails, SourceKind, SourceRef, Status, Template};
use proto::crm::documents::v2 as wire;

type RpcResult<T> = std::result::Result<T, ConnectError>;

fn kind(value: buffa::EnumValue<wire::DocumentKind>) -> RpcResult<Option<Kind>> {
    use wire::DocumentKind as W;
    match value {
        buffa::EnumValue::Known(W::DOCUMENT_KIND_UNSPECIFIED) => Ok(None),
        buffa::EnumValue::Known(W::DOCUMENT_KIND_PROPOSAL) => Ok(Some(Kind::Proposal)),
        buffa::EnumValue::Known(W::DOCUMENT_KIND_ORDER) => Ok(Some(Kind::Order)),
        buffa::EnumValue::Known(W::DOCUMENT_KIND_CONTRACT) => Ok(Some(Kind::Contract)),
        buffa::EnumValue::Known(W::DOCUMENT_KIND_PAYMENT_REQUEST) => Ok(Some(Kind::PaymentRequest)),
        buffa::EnumValue::Known(W::DOCUMENT_KIND_FULFILLMENT_ACT) => Ok(Some(Kind::FulfillmentAct)),
        buffa::EnumValue::Known(W::DOCUMENT_KIND_CONTRACT_ADDENDUM) => {
            Ok(Some(Kind::ContractAddendum))
        }
        _ => Err(ConnectError::invalid_argument("DOCUMENT_KIND_INVALID")),
    }
}
fn kind_wire(value: Kind) -> wire::DocumentKind {
    use wire::DocumentKind as W;
    match value {
        Kind::Proposal => W::DOCUMENT_KIND_PROPOSAL,
        Kind::Order => W::DOCUMENT_KIND_ORDER,
        Kind::Contract => W::DOCUMENT_KIND_CONTRACT,
        Kind::PaymentRequest => W::DOCUMENT_KIND_PAYMENT_REQUEST,
        Kind::FulfillmentAct => W::DOCUMENT_KIND_FULFILLMENT_ACT,
        Kind::ContractAddendum => W::DOCUMENT_KIND_CONTRACT_ADDENDUM,
    }
}
fn status(value: buffa::EnumValue<wire::DocumentStatus>) -> RpcResult<Option<Status>> {
    use wire::DocumentStatus as W;
    match value {
        buffa::EnumValue::Known(W::DOCUMENT_STATUS_UNSPECIFIED) => Ok(None),
        buffa::EnumValue::Known(W::DOCUMENT_STATUS_DRAFT) => Ok(Some(Status::Draft)),
        buffa::EnumValue::Known(W::DOCUMENT_STATUS_ISSUED) => Ok(Some(Status::Issued)),
        buffa::EnumValue::Known(W::DOCUMENT_STATUS_VOID) => Ok(Some(Status::Void)),
        buffa::EnumValue::Known(W::DOCUMENT_STATUS_CANCELLED) => Ok(Some(Status::Cancelled)),
        _ => Err(ConnectError::invalid_argument("DOCUMENT_STATUS_INVALID")),
    }
}
fn status_wire(value: Status) -> wire::DocumentStatus {
    use wire::DocumentStatus as W;
    match value {
        Status::Draft => W::DOCUMENT_STATUS_DRAFT,
        Status::Issued => W::DOCUMENT_STATUS_ISSUED,
        Status::Void => W::DOCUMENT_STATUS_VOID,
        Status::Cancelled => W::DOCUMENT_STATUS_CANCELLED,
    }
}
fn source_input(value: Option<&wire::DocumentSource>) -> RpcResult<SourceRef> {
    let v = value.ok_or_else(|| ConnectError::invalid_argument("DOCUMENT_SOURCE_REQUIRED"))?;
    use wire::DocumentSourceKind as W;
    let kind = match v.kind {
        buffa::EnumValue::Known(W::DOCUMENT_SOURCE_KIND_QUOTE) => SourceKind::Quote,
        buffa::EnumValue::Known(W::DOCUMENT_SOURCE_KIND_ORDER) => SourceKind::Order,
        buffa::EnumValue::Known(W::DOCUMENT_SOURCE_KIND_CONTRACT) => SourceKind::Contract,
        _ => {
            return Err(ConnectError::invalid_argument(
                "DOCUMENT_SOURCE_KIND_INVALID",
            ));
        }
    };
    Ok(SourceRef {
        kind,
        id: v.source_id.clone(),
        version: v.source_version,
        account_id: v.account_id.clone(),
    })
}
fn source_wire(value: SourceRef) -> wire::DocumentSource {
    use wire::DocumentSourceKind as W;
    let kind = match value.kind {
        SourceKind::Quote => W::DOCUMENT_SOURCE_KIND_QUOTE,
        SourceKind::Order => W::DOCUMENT_SOURCE_KIND_ORDER,
        SourceKind::Contract => W::DOCUMENT_SOURCE_KIND_CONTRACT,
    };
    wire::DocumentSource {
        kind: kind.into(),
        source_id: value.id,
        source_version: value.version,
        account_id: value.account_id,
        ..Default::default()
    }
}
fn party_input(value: Option<&wire::DocumentPartyDetails>) -> PartyDetails {
    PartyDetails {
        name: value.map(|v| v.name.clone()).unwrap_or_default(),
        address: value.map(|v| v.address.clone()).unwrap_or_default(),
        registration: value.map(|v| v.registration.clone()).unwrap_or_default(),
        payment_details: value.map(|v| v.payment_details.clone()).unwrap_or_default(),
    }
}
fn party_wire(value: PartyDetails) -> wire::DocumentPartyDetails {
    wire::DocumentPartyDetails {
        name: value.name,
        address: value.address,
        registration: value.registration,
        payment_details: value.payment_details,
        ..Default::default()
    }
}
fn template_input(value: Option<&wire::DocumentTemplate>) -> RpcResult<Template> {
    let v = value.ok_or_else(|| ConnectError::invalid_argument("DOCUMENT_TEMPLATE_REQUIRED"))?;
    Ok(Template {
        id: v.template_id.clone(),
        revision: v.revision,
        kind: kind(v.kind)?
            .ok_or_else(|| ConnectError::invalid_argument("DOCUMENT_KIND_REQUIRED"))?,
        title: v.title.clone(),
        issuer: party_input(v.issuer.as_option()),
        introduction: v.introduction.clone(),
        footer: v.footer.clone(),
        archived: v.archived,
        compact_layout: v.compact_layout,
        logo_png_base64: v.logo_png_base64.clone(),
        accent_color: v.accent_color.clone(),
    })
}
fn template_wire(value: Template) -> wire::DocumentTemplate {
    wire::DocumentTemplate {
        template_id: value.id,
        revision: value.revision,
        kind: kind_wire(value.kind).into(),
        title: value.title,
        issuer: Some(party_wire(value.issuer)).into(),
        introduction: value.introduction,
        footer: value.footer,
        archived: value.archived,
        compact_layout: value.compact_layout,
        logo_png_base64: value.logo_png_base64,
        accent_color: value.accent_color,
        ..Default::default()
    }
}
fn document_wire(value: Document) -> wire::CommercialDocument {
    let f = value.facts;
    wire::CommercialDocument {
        document_id: value.id,
        version: value.version,
        status: status_wire(value.status).into(),
        template: Some(template_wire(value.template)).into(),
        source: Some(source_wire(f.source)).into(),
        buyer: Some(party_wire(f.buyer)).into(),
        currency: f.currency,
        precision: f.precision,
        lines: f
            .lines
            .into_iter()
            .map(|l| wire::DocumentLine {
                name: l.name,
                details: l.details,
                quantity: l.quantity,
                unit_minor: l.unit_minor,
                gross_minor: l.gross_minor,
                discount_minor: l.discount_minor,
                charges_minor: l.charges_minor,
                total_minor: l.total_minor,
                ..Default::default()
            })
            .collect(),
        gross_minor: f.gross_minor,
        discount_minor: f.discount_minor,
        charges_minor: f.charges_minor,
        total_minor: f.total_minor,
        source_terms: f.source_terms,
        note: value.note,
        replaces_document_id: value.replaces_id,
        number: value.number,
        issued_at_unix_millis: value.issued_at_ms,
        void_reason: value.void_reason,
        cancel_reason: value.cancel_reason,
        ..Default::default()
    }
}
fn saved<T>(value: owner::Saved<T>, trace: &str) -> (T, core_v2::MutationReceipt) {
    let receipt = core_v2::MutationReceipt {
        request_id: trace.to_owned(),
        resource_version: value.version,
        replayed: value.replayed,
        original_request_id: value.replayed.then_some(value.original_request_id),
        ..Default::default()
    };
    (value.value, receipt)
}
fn page(input: Option<&core_v2::PageRequest>) -> RpcResult<(&str, u32)> {
    let size = owner::page_size(input.map(|v| v.page_size).unwrap_or_default())?;
    Ok((
        input.map(|v| v.page_token.as_str()).unwrap_or_default(),
        size,
    ))
}
fn page_info<T>(
    rows: &mut Vec<T>,
    size: u32,
    cursor: impl FnOnce(&T) -> String,
) -> core_v2::PageInfo {
    let next = if rows.len() > size as usize {
        rows.truncate(size as usize);
        rows.last().map(cursor).unwrap_or_default()
    } else {
        String::new()
    };
    core_v2::PageInfo {
        next_page_token: next,
        ..Default::default()
    }
}
impl DocumentsV2Service {
    fn db(&self) -> RpcResult<D1Database> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }
    fn context<'a>(&'a self, db: &'a D1Database, key: &'a str) -> owner::Context<'a> {
        owner::Context {
            db,
            actor: &self.actor,
            key,
            trace: &self.request_id,
        }
    }
    async fn apply(
        &self,
        id: &str,
        precondition: Option<&core_v2::MutationPrecondition>,
        action: owner::Change,
    ) -> RpcResult<(wire::CommercialDocument, core_v2::MutationReceipt)> {
        let (key, expected) = wire_precondition(precondition, false)?;
        let expected =
            expected.ok_or_else(|| ConnectError::invalid_argument("DOCUMENT_VERSION_REQUIRED"))?;
        let db = self.db()?;
        let (value, receipt) = saved(
            owner::change(&self.context(&db, &key), id, expected, action).await?,
            &self.request_id,
        );
        Ok((document_wire(value), receipt))
    }
}
fn signature_wire(value: SignatureState) -> wire::SignatureState {
    use wire::SignatureState as W;
    match value {
        SignatureState::NotRequested => W::SIGNATURE_STATE_NOT_REQUESTED,
        SignatureState::Requested => W::SIGNATURE_STATE_REQUESTED,
        SignatureState::Pending => W::SIGNATURE_STATE_PENDING,
        SignatureState::Confirmed => W::SIGNATURE_STATE_CONFIRMED,
        SignatureState::Rejected => W::SIGNATURE_STATE_REJECTED,
        SignatureState::Expired => W::SIGNATURE_STATE_EXPIRED,
        SignatureState::Cancelled => W::SIGNATURE_STATE_CANCELLED,
        SignatureState::Unknown => W::SIGNATURE_STATE_UNKNOWN,
    }
}
fn origin_wire(value: EvidenceOrigin) -> wire::SignatureEvidenceOrigin {
    match value {
        EvidenceOrigin::Manual => wire::SignatureEvidenceOrigin::SIGNATURE_EVIDENCE_ORIGIN_MANUAL,
        EvidenceOrigin::Fixture => wire::SignatureEvidenceOrigin::SIGNATURE_EVIDENCE_ORIGIN_FIXTURE,
    }
}
fn observation_input(value: &wire::SignatureObservation) -> RpcResult<Observation> {
    use wire::SignatureState as W;
    let state = match value.state {
        buffa::EnumValue::Known(W::SIGNATURE_STATE_PENDING) => SignatureState::Pending,
        buffa::EnumValue::Known(W::SIGNATURE_STATE_CONFIRMED) => SignatureState::Confirmed,
        buffa::EnumValue::Known(W::SIGNATURE_STATE_REJECTED) => SignatureState::Rejected,
        buffa::EnumValue::Known(W::SIGNATURE_STATE_EXPIRED) => SignatureState::Expired,
        buffa::EnumValue::Known(W::SIGNATURE_STATE_CANCELLED) => SignatureState::Cancelled,
        buffa::EnumValue::Known(W::SIGNATURE_STATE_UNKNOWN) => SignatureState::Unknown,
        _ => {
            return Err(ConnectError::invalid_argument(
                "DOCUMENT_SIGNATURE_STATE_INVALID",
            ));
        }
    };
    let origin = match value.origin {
        buffa::EnumValue::Known(
            wire::SignatureEvidenceOrigin::SIGNATURE_EVIDENCE_ORIGIN_MANUAL,
        ) => EvidenceOrigin::Manual,
        buffa::EnumValue::Known(
            wire::SignatureEvidenceOrigin::SIGNATURE_EVIDENCE_ORIGIN_FIXTURE,
        ) => EvidenceOrigin::Fixture,
        _ => {
            return Err(ConnectError::invalid_argument(
                "DOCUMENT_SIGNATURE_ORIGIN_INVALID",
            ));
        }
    };
    Ok(Observation {
        state,
        origin,
        signer: value.signer.clone(),
        artifact_sha256: value.artifact_sha256.clone(),
        envelope_reference: value.envelope_reference.clone(),
        event_reference: value.event_reference.clone(),
        sequence: value.sequence,
    })
}
fn delivery_wire(value: Delivery) -> wire::DocumentDelivery {
    wire::DocumentDelivery {
        delivery_id: value.id,
        document_id: value.document_id,
        document_version: value.document_version,
        artifact_sha256: value.artifact_sha256,
        recipient: value.recipient,
        expires_at_unix_millis: value.expires_at_ms,
        version: value.version,
        revoked: value.revoked,
        signature_state: signature_wire(value.signature_state).into(),
        observation: value
            .observation
            .map(|o| wire::SignatureObservation {
                state: signature_wire(o.state).into(),
                origin: origin_wire(o.origin).into(),
                signer: o.signer,
                artifact_sha256: o.artifact_sha256,
                envelope_reference: o.envelope_reference,
                event_reference: o.event_reference,
                sequence: o.sequence,
                ..Default::default()
            })
            .into(),
        ..Default::default()
    }
}
fn policy_wire(value: ArtifactPolicy) -> wire::DocumentArtifactPolicy {
    wire::DocumentArtifactPolicy {
        document_id: value.document_id,
        document_version: value.document_version,
        artifact_sha256: value.artifact_sha256,
        version: value.version,
        retain_until_unix_millis: value.retain_until_ms,
        legal_hold: value.legal_hold,
        quarantined: value.quarantined,
        reason: value.reason,
        ..Default::default()
    }
}

impl wire::DocumentService for DocumentsV2Service {
    #[worker::send]
    async fn request_document_delivery(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::RequestDocumentDeliveryRequest>,
    ) -> ServiceResult<wire::RequestDocumentDeliveryResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let db = self.db()?;
        let (delivery, receipt) = saved(
            owner::circulation::request(
                &self.context(&db, &key),
                owner::circulation::RequestDelivery {
                    id: input.delivery_id,
                    document_id: input.document_id,
                    document_version: input.document_version,
                    recipient: input.recipient,
                    expires_at_ms: input.expires_at_unix_millis,
                    request_signature: input.request_signature,
                },
            )
            .await?,
            &self.request_id,
        );
        RpcResponse::ok(wire::RequestDocumentDeliveryResponse {
            delivery: Some(delivery_wire(delivery)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn change_document_delivery(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ChangeDocumentDeliveryRequest>,
    ) -> ServiceResult<wire::ChangeDocumentDeliveryResponse> {
        let input = req.to_owned_message();
        use wire::DocumentDeliveryAction as A;
        let change = match input.action {
            buffa::EnumValue::Known(A::DOCUMENT_DELIVERY_ACTION_REVOKE)
                if input.observation.as_option().is_none() =>
            {
                DeliveryChange::Revoke
            }
            buffa::EnumValue::Known(A::DOCUMENT_DELIVERY_ACTION_CANCEL_SIGNATURE)
                if input.observation.as_option().is_none() =>
            {
                DeliveryChange::CancelSignature
            }
            buffa::EnumValue::Known(A::DOCUMENT_DELIVERY_ACTION_EXPIRE_SIGNATURE)
                if input.observation.as_option().is_none() =>
            {
                DeliveryChange::ExpireSignature
            }
            buffa::EnumValue::Known(A::DOCUMENT_DELIVERY_ACTION_OBSERVE) => {
                DeliveryChange::Observe(observation_input(
                    input.observation.as_option().ok_or_else(|| {
                        ConnectError::invalid_argument("DOCUMENT_SIGNATURE_OBSERVATION_REQUIRED")
                    })?,
                )?)
            }
            _ => {
                return Err(ConnectError::invalid_argument(
                    "DOCUMENT_DELIVERY_ACTION_INVALID",
                ));
            }
        };
        let (key, expected) = wire_precondition(input.precondition.as_option(), false)?;
        let db = self.db()?;
        let (delivery, receipt) = saved(
            owner::circulation::change(
                &self.context(&db, &key),
                &input.delivery_id,
                expected.ok_or_else(|| {
                    ConnectError::invalid_argument("DOCUMENT_DELIVERY_VERSION_REQUIRED")
                })?,
                change,
            )
            .await?,
            &self.request_id,
        );
        RpcResponse::ok(wire::ChangeDocumentDeliveryResponse {
            delivery: Some(delivery_wire(delivery)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_document_delivery(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetDocumentDeliveryRequest>,
    ) -> ServiceResult<wire::GetDocumentDeliveryResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        let value =
            owner::circulation::delivery(&db, &self.actor.tenant, &input.delivery_id).await?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => {
                owner::circulation::receipt_evidence(
                    &db,
                    &self.actor.tenant,
                    &input.delivery_id,
                    key,
                    true,
                )
                .await?
            }
            None => None,
        };
        RpcResponse::ok(wire::GetDocumentDeliveryResponse {
            delivery: Some(delivery_wire(value)).into(),
            confirmed_mutation: evidence
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
                .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn list_document_deliveries(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListDocumentDeliveriesRequest>,
    ) -> ServiceResult<wire::ListDocumentDeliveriesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        let mut values = owner::circulation::list(
            &self.db()?,
            &self.actor.tenant,
            &input.document_id,
            cursor,
            size,
        )
        .await?;
        let page_info = page_info(&mut values, size, |d| d.id.clone());
        RpcResponse::ok(wire::ListDocumentDeliveriesResponse {
            deliveries: values.into_iter().map(delivery_wire).collect(),
            page_info: Some(page_info).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_buyer_document(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetBuyerDocumentRequest>,
    ) -> ServiceResult<wire::GetBuyerDocumentResponse> {
        let input = req.to_owned_message();
        let (file, grant) = owner::circulation::buyer_download(
            &self.db()?,
            &self.actor,
            &input.delivery_id,
            input.document_version,
        )
        .await?;
        RpcResponse::ok(wire::GetBuyerDocumentResponse {
            artifact: Some(wire::DownloadDocumentResponse {
                filename: file.filename,
                media_type: "text/html; charset=utf-8".into(),
                content: file.content,
                sha256: file.digest,
                current_status: status_wire(file.current_status).into(),
                ..Default::default()
            })
            .into(),
            signature_state: signature_wire(grant.signature_state).into(),
            evidence_origin: grant
                .observation
                .map(|o| origin_wire(o.origin))
                .unwrap_or(wire::SignatureEvidenceOrigin::SIGNATURE_EVIDENCE_ORIGIN_UNSPECIFIED)
                .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn set_document_artifact_policy(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::SetDocumentArtifactPolicyRequest>,
    ) -> ServiceResult<wire::SetDocumentArtifactPolicyResponse> {
        let input = req.to_owned_message();
        let pre = input.precondition.as_option();
        let (key, expected) =
            wire_precondition(pre, pre.and_then(|p| p.expected_version).is_none())?;
        let db = self.db()?;
        let (value, receipt) = saved(
            owner::circulation::set_policy(
                &self.context(&db, &key),
                owner::circulation::PolicyInput {
                    document_id: input.document_id,
                    document_version: input.document_version,
                    retain_until_ms: input.retain_until_unix_millis,
                    legal_hold: input.legal_hold,
                    quarantined: input.quarantined,
                    reason: input.reason,
                },
                expected,
            )
            .await?,
            &self.request_id,
        );
        RpcResponse::ok(wire::SetDocumentArtifactPolicyResponse {
            policy: Some(policy_wire(value)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_document_artifact_policy(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetDocumentArtifactPolicyRequest>,
    ) -> ServiceResult<wire::GetDocumentArtifactPolicyResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        let value = owner::circulation::policy(&db, &self.actor.tenant, &input.document_id).await?;
        let evidence = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => {
                owner::circulation::receipt_evidence(
                    &db,
                    &self.actor.tenant,
                    &input.document_id,
                    key,
                    false,
                )
                .await?
            }
            None => None,
        };
        RpcResponse::ok(wire::GetDocumentArtifactPolicyResponse {
            policy: value.map(policy_wire).into(),
            confirmed_mutation: evidence
                .map(
                    |(version, original_request_id)| core_v2::MutationCommitEvidence {
                        request_id: self.request_id.clone(),
                        resource_version: version,
                        original_request_id,
                        ..Default::default()
                    },
                )
                .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn publish_document_template(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::PublishDocumentTemplateRequest>,
    ) -> ServiceResult<wire::PublishDocumentTemplateResponse> {
        let input = req.to_owned_message();
        let template = template_input(input.template.as_option())?;
        let (key, expected) =
            wire_precondition(input.precondition.as_option(), template.revision == 1)?;
        let db = self.db()?;
        let (value, receipt) = saved(
            owner::publish(&self.context(&db, &key), template, expected).await?,
            &self.request_id,
        );
        RpcResponse::ok(wire::PublishDocumentTemplateResponse {
            template: Some(template_wire(value)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_document_template(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetDocumentTemplateRequest>,
    ) -> ServiceResult<wire::GetDocumentTemplateResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        let template =
            owner::get_template(&db, &self.actor.tenant, &input.template_id, input.revision)
                .await?;
        let confirmed = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::template_evidence(&db, &self.actor.tenant, &input.template_id, key)
                .await?
                .map(|(version, original)| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: version,
                    original_request_id: original,
                    ..Default::default()
                }),
            None => None,
        };
        RpcResponse::ok(wire::GetDocumentTemplateResponse {
            template: Some(template_wire(template)).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_document_templates(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListDocumentTemplatesRequest>,
    ) -> ServiceResult<wire::ListDocumentTemplatesResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        let mut rows = owner::templates(
            &self.db()?,
            &self.actor.tenant,
            kind(input.kind)?,
            cursor,
            size,
            input.latest_only,
        )
        .await?;
        let info = page_info(&mut rows, size, |v| format!("{}/{:020}", v.id, v.revision));
        RpcResponse::ok(wire::ListDocumentTemplatesResponse {
            templates: rows.into_iter().map(template_wire).collect(),
            page_info: Some(info).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn create_document(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CreateDocumentRequest>,
    ) -> ServiceResult<wire::CreateDocumentResponse> {
        let input = req.to_owned_message();
        let (key, _) = wire_precondition(input.precondition.as_option(), true)?;
        let row = owner::Create {
            id: input.document_id,
            template_id: input.template_id,
            template_revision: input.template_revision,
            source: source_input(input.source.as_option())?,
            buyer: party_input(input.buyer_details.as_option()),
            note: input.note,
            replaces_id: input.replaces_document_id,
        };
        let db = self.db()?;
        let (value, receipt) = saved(
            owner::create(&self.context(&db, &key), row).await?,
            &self.request_id,
        );
        RpcResponse::ok(wire::CreateDocumentResponse {
            document: Some(document_wire(value)).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn edit_document_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::EditDocumentDraftRequest>,
    ) -> ServiceResult<wire::EditDocumentDraftResponse> {
        let input = req.to_owned_message();
        let (document, receipt) = self
            .apply(
                &input.document_id,
                input.precondition.as_option(),
                owner::Change::Edit {
                    note: input.note,
                    source_version: input.source_version,
                    template_id: input.template_id,
                    template_revision: input.template_revision,
                    buyer: input
                        .buyer_details
                        .as_option()
                        .map(|value| party_input(Some(value))),
                },
            )
            .await?;
        RpcResponse::ok(wire::EditDocumentDraftResponse {
            document: Some(document).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn issue_document(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::IssueDocumentRequest>,
    ) -> ServiceResult<wire::IssueDocumentResponse> {
        let input = req.to_owned_message();
        let (document, receipt) = self
            .apply(
                &input.document_id,
                input.precondition.as_option(),
                owner::Change::Issue,
            )
            .await?;
        RpcResponse::ok(wire::IssueDocumentResponse {
            document: Some(document).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn void_document(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::VoidDocumentRequest>,
    ) -> ServiceResult<wire::VoidDocumentResponse> {
        let input = req.to_owned_message();
        let (document, receipt) = self
            .apply(
                &input.document_id,
                input.precondition.as_option(),
                owner::Change::Void(input.reason),
            )
            .await?;
        RpcResponse::ok(wire::VoidDocumentResponse {
            document: Some(document).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn cancel_document_draft(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::CancelDocumentDraftRequest>,
    ) -> ServiceResult<wire::CancelDocumentDraftResponse> {
        let input = req.to_owned_message();
        let (document, receipt) = self
            .apply(
                &input.document_id,
                input.precondition.as_option(),
                owner::Change::Cancel(input.reason),
            )
            .await?;
        RpcResponse::ok(wire::CancelDocumentDraftResponse {
            document: Some(document).into(),
            receipt: Some(receipt).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_document(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::GetDocumentRequest>,
    ) -> ServiceResult<wire::GetDocumentResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        let value = owner::get(&db, &self.actor.tenant, &input.document_id, input.version).await?;
        let confirmed = match receipt_key(input.receipt_idempotency_key.as_deref())? {
            Some(key) => owner::evidence(&db, &self.actor.tenant, &input.document_id, key)
                .await?
                .map(|(version, original)| core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: version,
                    original_request_id: original,
                    ..Default::default()
                }),
            None => None,
        };
        RpcResponse::ok(wire::GetDocumentResponse {
            document: Some(document_wire(value)).into(),
            confirmed_mutation: confirmed.into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_documents(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListDocumentsRequest>,
    ) -> ServiceResult<wire::ListDocumentsResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        let mut rows = owner::list(
            &self.db()?,
            &self.actor.tenant,
            owner::Filter {
                account: &input.account_id,
                attachment_deal: input.attachment_deal_id.as_deref(),
                kind: kind(input.kind)?,
                status: status(input.status)?,
                source: &input.source_id,
                number_query: &input.number_query,
                discovery_query: &input.discovery_query,
                request_id: &self.request_id,
                issued_from: input.issued_from_unix_millis,
                issued_until: input.issued_until_unix_millis,
                newest_first: input.newest_first,
                replaces_document_id: &input.replaces_document_id,
                exclude_cancelled: input.exclude_cancelled,
                cursor,
                size,
            },
        )
        .await?;
        let info = page_info(&mut rows, size, |v| {
            owner::document_cursor(v, input.newest_first)
        });
        RpcResponse::ok(wire::ListDocumentsResponse {
            documents: rows.into_iter().map(document_wire).collect(),
            page_info: Some(info).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_document_history(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::ListDocumentHistoryRequest>,
    ) -> ServiceResult<wire::ListDocumentHistoryResponse> {
        let input = req.to_owned_message();
        let (cursor, size) = page(input.page.as_option())?;
        let mut rows = owner::history(
            &self.db()?,
            &self.actor.tenant,
            &input.document_id,
            owner::history_cursor(cursor)?,
            size,
        )
        .await?;
        let info = page_info(&mut rows, size, |v| v.version.to_string());
        let events = rows
            .into_iter()
            .map(|row| {
                Ok(wire::DocumentEvent {
                    document: Some(document_wire(owner::history_document(&row)?)).into(),
                    action: row.action,
                    actor: row.actor,
                    request_id: row.request_id,
                    occurred_at_unix_millis: row.created_at_ms,
                    ..Default::default()
                })
            })
            .collect::<RpcResult<Vec<_>>>()?;
        RpcResponse::ok(wire::ListDocumentHistoryResponse {
            events,
            page_info: Some(info).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn download_document(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, wire::DownloadDocumentRequest>,
    ) -> ServiceResult<wire::DownloadDocumentResponse> {
        let input = req.to_owned_message();
        let db = self.db()?;
        let file = if let Some(interaction_id) = input.interaction_id.as_deref() {
            let item = crate::activity_interactions::get_visible(&db, &self.actor, interaction_id)
                .await
                .map_err(|_| ConnectError::unavailable("INTERACTION_READ_FAILED"))?
                .ok_or_else(|| ConnectError::not_found("INTERACTION_DOCUMENT_NOT_FOUND"))?;
            let attachment = item
                .documents
                .iter()
                .find(|value| {
                    value.document_id == input.document_id && value.version == input.version
                })
                .ok_or_else(|| ConnectError::not_found("INTERACTION_DOCUMENT_NOT_FOUND"))?;
            let file = owner::interaction_attachment(
                &db,
                &self.actor.tenant,
                &item.account_id,
                item.deal_id.as_deref(),
                &input.document_id,
                input.version,
            )
            .await?;
            if file.digest != attachment.sha256 {
                return Err(ConnectError::unavailable(
                    "INTERACTION_DOCUMENT_DIGEST_MISMATCH",
                ));
            }
            file
        } else {
            owner::download(&db, &self.actor.tenant, &input.document_id, input.version).await?
        };
        RpcResponse::ok(wire::DownloadDocumentResponse {
            filename: file.filename,
            media_type: "text/html; charset=utf-8".into(),
            content: file.content,
            sha256: file.digest,
            current_status: status_wire(file.current_status).into(),
            ..Default::default()
        })
    }
}
