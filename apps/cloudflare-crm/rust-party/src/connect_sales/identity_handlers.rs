//! Generated Connect trait for the existing IdentityV2Service Rust domain owner.
//! Access, tenant, and the single native router are defined by the parent.
use super::*;
use crate::diagnostics;

impl IdentityV2Service {
    fn d1(&self) -> std::result::Result<D1Database, ConnectError> {
        self.env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))
    }
    fn merge_wire(
        operation: &crm_identity_resolution::MergeOperation,
    ) -> identity_wire::MergeOperation {
        identity_wire::MergeOperation {
            operation_id: operation.operation_id().as_str().to_owned(),
            source_party_id: operation.source_party_ref().as_str().to_owned(),
            survivor_party_id: operation.survivor_party_ref().as_str().to_owned(),
            source_party_version: operation.source_party_version(),
            survivor_party_version: operation.survivor_party_version(),
            reason: operation.reason().as_str().to_owned(),
            active: operation.status() == crm_identity_resolution::MergeOperationStatus::Active,
            version: operation.version(),
            unmerge_reason: operation
                .unmerge_decision()
                .map(|d| d.reason().as_str().to_owned()),
            decided_by: operation.decided_by().as_str().to_owned(),
            reviewed_candidate: identity_resolution::reviewed_decision_ref(operation)
                .map(|(id, version)| identity_wire::ReviewedCandidateReference {
                    case_id: id.to_owned(),
                    case_version: version,
                    ..Default::default()
                })
                .into(),
            survivorship: operation
                .survivorship()
                .iter()
                .map(|selection| identity_wire::FieldSurvivorship {
                    field_path: selection.field_path().as_str().to_owned(),
                    source_party_id: selection.provenance_party_ref().as_str().to_owned(),
                    source_party_version: selection.provenance_party_version(),
                    evidence_ref: selection.evidence_ref().as_str().to_owned(),
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }
    fn merge_receipt(&self, commit: &identity_resolution::MergeCommit) -> core_v2::MutationReceipt {
        core_v2::MutationReceipt {
            request_id: self.request_id.clone(),
            resource_version: commit.operation.version(),
            replayed: commit.replayed,
            original_request_id: Some(commit.original_request_id.clone()),
            ..Default::default()
        }
    }
}

impl IdentityV2Service {
    fn candidate_wire(
        case: &crm_identity_resolution::DuplicateCandidateCase,
    ) -> identity_wire::DuplicateCandidateCase {
        identity_wire::DuplicateCandidateCase {
            case_id: case.case_id().as_str().to_owned(),
            left_party_id: case.pair().left().as_str().to_owned(),
            right_party_id: case.pair().right().as_str().to_owned(),
            status: identity_resolution::candidate_status(case).to_owned(),
            version: case.version(),
            evidence_history: case
                .evidence_history()
                .iter()
                .map(|evidence| identity_wire::CandidateEvidenceVersion {
                    left_party_version: evidence.left_party_version(),
                    right_party_version: evidence.right_party_version(),
                    matcher_profile: evidence.matcher_profile().as_str().to_owned(),
                    signal_kinds: evidence
                        .signals()
                        .iter()
                        .map(|signal| signal.kind().as_str().to_owned())
                        .collect(),
                    generated_at_unix_nanos: evidence.generated_at_unix_nanos(),
                    ..Default::default()
                })
                .collect(),
            decision_reason: case
                .decision_reason()
                .map(|reason| reason.as_str().to_owned()),
            superseded_decisions: case
                .superseded_decisions()
                .iter()
                .map(|decision| identity_wire::SupersededCandidateDecision {
                    version: decision.version,
                    evidence_count: decision.evidence_count as u32,
                    status: match decision.status {
                        crm_identity_resolution::DuplicateCandidateCaseStatus::Dismissed => {
                            "dismissed"
                        }
                        crm_identity_resolution::DuplicateCandidateCaseStatus::ConfirmedDuplicate => {
                            "confirmed_duplicate"
                        }
                        crm_identity_resolution::DuplicateCandidateCaseStatus::Open => "open",
                    }
                    .to_owned(),
                    reason: decision.reason.as_str().to_owned(),
                    decided_at_unix_nanos: decision.decided_at_unix_nanos,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        }
    }
}

impl identity_wire::IdentityResolutionService for IdentityV2Service {
    #[worker::send]
    async fn review_duplicate_candidate(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, identity_wire::ReviewDuplicateCandidateRequest>,
    ) -> ServiceResult<identity_wire::ReviewDuplicateCandidateResponse> {
        let input = req.to_owned_message();
        let left = PartyV3Service::valid_id(&input.left_party_id)?;
        let right = PartyV3Service::valid_id(&input.right_party_id)?;
        if matches!(input.action.as_str(), "register" | "refresh" | "reopen") {
            PartyV3Service::valid_id(&input.left_contact_point_id)?;
            PartyV3Service::valid_id(&input.right_contact_point_id)?;
        }
        let pre = input
            .precondition
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("mutation precondition required"))?;
        let committed = identity_resolution::review_candidate(
            &self.d1()?,
            &self.actor,
            identity_resolution::CandidateReviewInput {
                left_party: left.as_str().to_owned(),
                right_party: right.as_str().to_owned(),
                left_party_version: input.left_party_version,
                right_party_version: input.right_party_version,
                left_contact: input.left_contact_point_id,
                right_contact: input.right_contact_point_id,
                left_contact_version: input.left_contact_version,
                right_contact_version: input.right_contact_version,
                action: input.action,
                expected_version: pre.expected_version,
                key: pre.idempotency_key.clone(),
            },
            &self.request_id,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "ReviewDuplicateCandidate",
                &self.request_id,
                "IDENTITY_CANDIDATE_WRITE_UNAVAILABLE",
            )
        })?
        .map_err(|failure| failure.connect("ReviewDuplicateCandidate", &self.request_id))?;
        RpcResponse::ok(identity_wire::ReviewDuplicateCandidateResponse {
            candidate_case: Some(Self::candidate_wire(&committed.case)).into(),
            receipt: Some(core_v2::MutationReceipt {
                request_id: self.request_id.clone(),
                resource_version: committed.case.version(),
                replayed: committed.replayed,
                original_request_id: Some(committed.original_request_id),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn get_duplicate_candidate_case(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, identity_wire::GetDuplicateCandidateCaseRequest>,
    ) -> ServiceResult<identity_wire::GetDuplicateCandidateCaseResponse> {
        let db = self.d1()?;
        let tenant = &self.actor.tenant;
        let id = if req.case_id.is_empty() {
            let first = PartyV3Service::valid_id(req.first_party_id)?;
            let second = PartyV3Service::valid_id(req.second_party_id)?;
            let pair = (|| {
                CanonicalPartyPair::try_new(
                    PartyReference::try_new(first.as_str())?,
                    PartyReference::try_new(second.as_str())?,
                )
            })()
            .map_err(|_| ConnectError::invalid_argument("invalid candidate pair"))?;
            for party in [pair.left(), pair.right()] {
                if parties::stored(&db, tenant, party.as_str())
                    .await
                    .map_err(|error| diagnostics::read_error(&self.request_id, &error))?
                    .is_none()
                {
                    return Err(ConnectError::not_found("IDENTITY_PARTY_NOT_FOUND"));
                }
            }
            crm_identity_resolution::DuplicateCandidateCaseId::for_pair(&pair)
                .map_err(|_| ConnectError::invalid_argument("invalid candidate pair"))?
                .as_str()
                .to_owned()
        } else {
            if !req.first_party_id.is_empty() || !req.second_party_id.is_empty() {
                return Err(ConnectError::invalid_argument(
                    "choose candidate ID or pair",
                ));
            }
            PartyV3Service::valid_id(req.case_id)?.as_str().to_owned()
        };
        let row = identity_resolution::candidate_case_row(&db, tenant, &id)
            .await
            .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
        let case = row
            .as_ref()
            .map(|row| row.case())
            .transpose()
            .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
        if case.is_none() && !req.case_id.is_empty() {
            return Err(ConnectError::not_found("IDENTITY_CANDIDATE_NOT_FOUND"));
        }
        let confirmed_mutation = if let Some(key) = receipt_key(req.receipt_idempotency_key)? {
            let receipt = identity_resolution::candidate_receipt(&db, tenant, key)
                .await
                .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
            if let Some(receipt) = receipt {
                let saved = crm_identity_resolution::decode_duplicate_candidate_case_state(
                    receipt.state.as_bytes(),
                )
                .map_err(|_| ConnectError::unavailable("IDENTITY_CANDIDATE_RECEIPT_INVALID"))?;
                if saved.case_id().as_str() != id {
                    return Err(ConnectError::aborted(
                        "IDENTITY_CANDIDATE_RECEIPT_NOT_MATCHED",
                    ));
                }
                Some(core_v2::MutationCommitEvidence {
                    request_id: self.request_id.clone(),
                    resource_version: saved.version(),
                    original_request_id: receipt.original_request_id,
                    ..Default::default()
                })
            } else {
                None
            }
        } else {
            None
        };
        let review_freshness = match row.as_ref() {
            Some(row) => row
                .review_freshness(&db, tenant)
                .await
                .map_err(|error| diagnostics::read_error(&self.request_id, &error))?,
            None => "absent",
        };
        RpcResponse::ok(identity_wire::GetDuplicateCandidateCaseResponse {
            case_id: id,
            candidate_case: case.as_ref().map(Self::candidate_wire).into(),
            confirmed_mutation: confirmed_mutation.into(),
            review_freshness: review_freshness.to_owned(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn find_shared_email_candidates(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, identity_wire::FindSharedEmailCandidatesRequest>,
    ) -> ServiceResult<identity_wire::FindSharedEmailCandidatesResponse> {
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let after = &req.page.page_token;
        let phone_scope =
            req.contact_kind == identity_wire::SharedContactKind::SHARED_CONTACT_KIND_PHONE;
        let (first, second) = if after.is_empty() {
            (String::new(), String::new())
        } else {
            let cursor: &str = if phone_scope {
                after.strip_prefix("phone:").ok_or_else(|| {
                    ConnectError::invalid_argument("invalid page_token for phone scope")
                })?
            } else {
                after
            };
            let (first, second): (String, String) = serde_json::from_str(cursor)
                .map_err(|_| ConnectError::invalid_argument("invalid page_token"))?;
            PartyV3Service::valid_id(&first)?;
            PartyV3Service::valid_id(&second)?;
            if first >= second {
                return Err(ConnectError::invalid_argument("invalid page_token"));
            }
            (first, second)
        };
        let db = self
            .env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))?;
        let contact_kind = match req.contact_kind {
            buffa::EnumValue::Known(
                identity_wire::SharedContactKind::SHARED_CONTACT_KIND_UNSPECIFIED,
            )
            | buffa::EnumValue::Known(
                identity_wire::SharedContactKind::SHARED_CONTACT_KIND_EMAIL,
            ) => crm_contact_points::ContactPointKind::Email,
            buffa::EnumValue::Known(
                identity_wire::SharedContactKind::SHARED_CONTACT_KIND_PHONE,
            ) => crm_contact_points::ContactPointKind::Phone,
            _ => {
                return Err(ConnectError::invalid_argument(
                    "IDENTITY_CONTACT_KIND_INVALID",
                ));
            }
        };
        let candidates = match identity_resolution::candidates_typed(
            &db,
            &self.actor.tenant,
            (&first, &second),
            size as usize,
            contact_kind,
        )
        .await
        .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
        {
            Ok(items) => items,
            Err(identity_resolution::CandidateError::SourceChanged) => {
                return Err(ConnectError::aborted("IDENTITY_RESOLUTION_SOURCE_CHANGED"));
            }
        };
        let mut items = Vec::new();
        for candidate in candidates.iter().take(size as usize) {
            items.push(identity_wire::SharedEmailCandidate {
                first_party: Some(PartyV3Service::convert(&candidate.first)?).into(),
                second_party: Some(PartyV3Service::convert(&candidate.second)?).into(),
                first_contact_point_id: candidate.first_contact_point_id.clone(),
                second_contact_point_id: candidate.second_contact_point_id.clone(),
                both_contacts_verified: candidate.both_verified,
                first_contact_version: candidate.first_contact_version,
                second_contact_version: candidate.second_contact_version,
                contact_kind: match contact_kind {
                    crm_contact_points::ContactPointKind::Phone => {
                        identity_wire::SharedContactKind::SHARED_CONTACT_KIND_PHONE.into()
                    }
                    _ => identity_wire::SharedContactKind::SHARED_CONTACT_KIND_EMAIL.into(),
                },
                ..Default::default()
            });
        }
        let next = if candidates.len() > size as usize {
            let last = &candidates[size as usize - 1];
            let cursor = serde_json::to_string(&(
                last.first.party_id().as_str(),
                last.second.party_id().as_str(),
            ))
            .map_err(|_| ConnectError::internal("candidate cursor unavailable"))?;
            if phone_scope {
                format!("phone:{cursor}")
            } else {
                cursor
            }
        } else {
            String::new()
        };
        RpcResponse::ok(identity_wire::FindSharedEmailCandidatesResponse {
            candidates: items,
            page_info: Some(core_v2::PageInfo {
                next_page_token: next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn compare_parties(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, identity_wire::ComparePartiesRequest>,
    ) -> ServiceResult<identity_wire::ComparePartiesResponse> {
        let first = PartyV3Service::valid_id(req.first_party_id)?;
        let second = PartyV3Service::valid_id(req.second_party_id)?;
        let pair = CanonicalPartyPair::try_new(
            PartyReference::try_new(first.as_str())
                .map_err(|_| ConnectError::invalid_argument("invalid first_party_id"))?,
            PartyReference::try_new(second.as_str())
                .map_err(|_| ConnectError::invalid_argument("invalid second_party_id"))?,
        )
        .map_err(|_| ConnectError::invalid_argument("IDENTITY_RESOLUTION_SELF_PAIR_INVALID"))?;
        let db = self
            .env
            .d1("DB")
            .map_err(|_| ConnectError::internal("D1 unavailable"))?;
        let comparison =
            identity_resolution::compare_typed(&db, &self.actor.tenant, &pair, first.as_str())
                .await
                .map_err(|error| crate::diagnostics::read_error(&self.request_id, &error))?
                .ok_or_else(|| ConnectError::not_found("PARTIES_NOT_FOUND"))?;
        use crm_identity_resolution::NamePreference;
        let name_review = &comparison.name_review;
        let (outcome, preferred_party_id) = match name_review.preference {
            NamePreference::First => (
                "preferred",
                Some(comparison.first.party_id().as_str().to_owned()),
            ),
            NamePreference::Second => (
                "preferred",
                Some(comparison.second.party_id().as_str().to_owned()),
            ),
            NamePreference::EqualValues => ("equal_values", None),
            NamePreference::Conflict => ("conflict", None),
            NamePreference::IncompatibleKinds => ("incompatible_kinds", None),
        };
        let display_name_review = identity_wire::DisplayNameReview {
            rule: crm_identity_resolution::NAME_AUTHORSHIP_RULE_V1.to_owned(),
            first_provenance: name_review.first_provenance.as_str().to_owned(),
            second_provenance: name_review.second_provenance.as_str().to_owned(),
            outcome: outcome.to_owned(),
            preferred_party_id,
            ..Default::default()
        };
        let mut source_field_observations = Vec::new();
        for row in comparison.source_field_observations {
            let count = row.observation_count.parse::<u64>().map_err(|_| {
                ConnectError::unavailable("IDENTITY_SOURCE_OBSERVATION_COUNT_INVALID")
            })?;
            source_field_observations.push(identity_wire::SourceFieldObservationSummary {
                party_id: row.party_id,
                source_id: row.source_id,
                field_path: row.field_path,
                bound_party_version: row.bound_party_version,
                latest_observed_party_version: row.latest_observed_party_version,
                observation_count: count,
                current_value_observed: row.current_value_observed == 1,
                current_value_created_from_source: row.current_value_created_from_source == 1,
                ..Default::default()
            });
        }
        RpcResponse::ok(identity_wire::ComparePartiesResponse {
            first_party: Some(PartyV3Service::convert(&comparison.first)?).into(),
            second_party: Some(PartyV3Service::convert(&comparison.second)?).into(),
            same_party_id: false,
            identity_confirmed: false,
            operator_confirmed: comparison.operator_confirmed,
            source_field_observations,
            display_name_review: Some(display_name_review).into(),
            original_references: comparison
                .original_references
                .into_iter()
                .map(|r| identity_wire::OriginalReferenceSummary {
                    party_id: r.party_id,
                    resource_kind: r.resource_kind,
                    reference_count: r.reference_count,
                    ..Default::default()
                })
                .collect(),
            ..Default::default()
        })
    }

    #[worker::send]
    async fn merge_party(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, identity_wire::MergePartyRequest>,
    ) -> ServiceResult<identity_wire::MergePartyResponse> {
        let input = req.to_owned_message();
        let id = PartyV3Service::valid_id(&input.operation_id)?;
        let source = PartyV3Service::valid_id(&input.source_party_id)?;
        let survivor = PartyV3Service::valid_id(&input.survivor_party_id)?;
        let pre = input
            .precondition
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("mutation precondition required"))?;
        if pre.expected_version.is_some() {
            return Err(ConnectError::invalid_argument(
                "merge create must not include expected_version",
            ));
        }
        let reviewed_candidate = input
            .reviewed_candidate
            .as_option()
            .map(|reference| {
                Ok::<_, ConnectError>((
                    PartyV3Service::valid_id(&reference.case_id)?
                        .as_str()
                        .to_owned(),
                    reference.case_version,
                ))
            })
            .transpose()?;
        let db = self.d1()?;
        let committed = identity_resolution::create_merge_typed(
            &db,
            &self.actor,
            identity_resolution::CreateMergeInput {
                operation_id: id.as_str().to_owned(),
                source_party_id: source.as_str().to_owned(),
                source_version: input.source_party_version,
                survivor_party_id: survivor.as_str().to_owned(),
                survivor_version: input.survivor_party_version,
                reason: input.reason,
                reviewed_candidate,
                display_name_rule: input.display_name_rule,
            },
            &pre.idempotency_key,
            &self.request_id,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "MergeParty",
                &self.request_id,
                "IDENTITY_MERGE_WRITE_UNAVAILABLE",
            )
        })?
        .map_err(|failure| failure.connect("MergeParty", &self.request_id))?;
        RpcResponse::ok(identity_wire::MergePartyResponse {
            operation: Some(Self::merge_wire(&committed.operation)).into(),
            receipt: Some(self.merge_receipt(&committed)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn unmerge_party(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, identity_wire::UnmergePartyRequest>,
    ) -> ServiceResult<identity_wire::UnmergePartyResponse> {
        let input = req.to_owned_message();
        let id = PartyV3Service::valid_id(&input.operation_id)?;
        let pre = input
            .precondition
            .as_option()
            .ok_or_else(|| ConnectError::invalid_argument("mutation precondition required"))?;
        let expected = pre
            .expected_version
            .ok_or_else(|| ConnectError::invalid_argument("unmerge expected_version required"))?;
        if expected < 1 {
            return Err(ConnectError::invalid_argument(
                "unmerge expected_version invalid",
            ));
        }
        let db = self.d1()?;
        let committed = identity_resolution::unmerge_typed(
            &db,
            &self.actor,
            identity_resolution::UnmergeInput {
                operation_id: id.as_str(),
                expected_version: expected,
                source_version: input.source_party_version,
                survivor_version: input.survivor_party_version,
                reason: input.reason,
                reviewed_links: input
                    .reviewed_links
                    .into_iter()
                    .map(|link| {
                        let resource_kind = match link.kind {
                            buffa::EnumValue::Known(
                                identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_ACCOUNT_CASE,
                            ) => identity_resolution::UnmergeLinkKind::AccountCase,
                            buffa::EnumValue::Known(
                                identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_ACCOUNT_CONTRACT,
                            ) => identity_resolution::UnmergeLinkKind::AccountContract,
                            buffa::EnumValue::Known(
                                identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_ACCOUNT_DEAL,
                            ) => identity_resolution::UnmergeLinkKind::AccountDeal,
                            buffa::EnumValue::Known(
                                identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_ACCOUNT_DOCUMENT,
                            ) => identity_resolution::UnmergeLinkKind::AccountDocument,
                            buffa::EnumValue::Known(
                                identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_ACCOUNT_ORDER,
                            ) => identity_resolution::UnmergeLinkKind::AccountOrder,
                            buffa::EnumValue::Known(
                                identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_SUPPORT_CASE,
                            ) => identity_resolution::UnmergeLinkKind::SupportCase,
                            _ => {
                                return Err(ConnectError::invalid_argument(
                                    "IDENTITY_UNMERGE_LINK_KIND_INVALID",
                                ));
                            }
                        };
                        Ok(identity_resolution::UnmergeLinkReference {
                            resource_kind,
                            resource_id: link.resource_id,
                            party_id: link.party_id,
                            account_id: link.account_id,
                            resource_version: link.resource_version,
                            account_version: link.account_version,
                        })
                    })
                    .collect::<std::result::Result<Vec<_>, ConnectError>>()?,
            },
            &pre.idempotency_key,
            &self.request_id,
        )
        .await
        .map_err(|_| {
            diagnostics::mutation_adapter_error(
                "UnmergeParty",
                &self.request_id,
                "IDENTITY_UNMERGE_WRITE_UNAVAILABLE",
            )
        })?
        .map_err(|failure| failure.connect("UnmergeParty", &self.request_id))?;
        RpcResponse::ok(identity_wire::UnmergePartyResponse {
            operation: Some(Self::merge_wire(&committed.operation)).into(),
            receipt: Some(self.merge_receipt(&committed)).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn get_merge_operation(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, identity_wire::GetMergeOperationRequest>,
    ) -> ServiceResult<identity_wire::GetMergeOperationResponse> {
        let id = PartyV3Service::valid_id(req.operation_id)?;
        let db = self.d1()?;
        let operation = identity_resolution::stored_merge(&db, &self.actor.tenant, id.as_str())
            .await
            .map_err(|_| ConnectError::unavailable("IDENTITY_MERGE_READ_UNAVAILABLE"))?
            .ok_or_else(|| ConnectError::not_found("IDENTITY_MERGE_NOT_FOUND"))?;
        let confirmed_mutation = match receipt_key(req.receipt_idempotency_key)? {
            None => None,
            Some(key) => {
                let prior = identity_resolution::merge_receipt(&db, &self.actor.tenant, key)
                    .await
                    .map_err(|_| ConnectError::unavailable("IDENTITY_MERGE_RECEIPT_UNAVAILABLE"))?;
                prior.map(|proof|->std::result::Result<core_v2::MutationCommitEvidence,ConnectError>{
                    let stored=crm_identity_resolution::decode_merge_operation_state(proof.state.as_bytes())
                        .map_err(|_|ConnectError::unavailable("IDENTITY_MERGE_RECEIPT_INVALID"))?;
                    if stored.operation_id().as_str()!=id.as_str() || proof.original_request_id.is_empty(){
                        return Err(ConnectError::aborted("IDENTITY_MERGE_RECEIPT_NOT_MATCHED"));
                    }
                    Ok(core_v2::MutationCommitEvidence{
                        request_id:self.request_id.clone(),
                        resource_version:stored.version(),
                        original_request_id:proof.original_request_id,
                        ..Default::default()
                    })
                }).transpose()?
            }
        };
        let snapshot =
            identity_resolution::reference_snapshot(&db, &self.actor.tenant, id.as_str())
                .await
                .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
        let snapshot =
            snapshot.map(
                |(scope_version, references)| identity_wire::MergeReferenceSnapshot {
                    scope_version,
                    references: references
                        .into_iter()
                        .map(|reference| identity_wire::OriginalReferenceSummary {
                            party_id: reference.party_id,
                            resource_kind: reference.resource_kind,
                            reference_count: reference.reference_count,
                            ..Default::default()
                        })
                        .collect(),
                    ..Default::default()
                },
            );
        let size = if req.review_page.page_size == 0 {
            100
        } else {
            req.review_page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument(
                "review page_size exceeds 100",
            ));
        }
        let token = &req.review_page.page_token;
        let after: (String, String, String) = if token.is_empty() {
            (String::new(), String::new(), String::new())
        } else {
            let value: (String, String, String) = serde_json::from_str(token)
                .map_err(|_| ConnectError::invalid_argument("invalid review page_token"))?;
            if !matches!(
                value.0.as_str(),
                "account_case"
                    | "account_contract"
                    | "account_deal"
                    | "account_document"
                    | "account_order"
                    | "support_case"
            ) {
                return Err(ConnectError::invalid_argument("invalid review page_token"));
            }
            PartyV3Service::valid_id(&value.1)?;
            PartyV3Service::valid_id(&value.2)?;
            value
        };
        let review = identity_resolution::unmerge_link_review(
            &db,
            &self.actor.tenant,
            &operation,
            (&after.0, &after.1, &after.2),
            size as usize,
        )
        .await
        .map_err(|error| diagnostics::read_error(&self.request_id, &error))?;
        let link_review = identity_wire::UnmergeLinkReview {
            links: review
                .links
                .into_iter()
                .map(|link| identity_wire::UnmergeLinkReference {
                    kind: match link.resource_kind {
                        identity_resolution::UnmergeLinkKind::AccountCase => {
                            identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_ACCOUNT_CASE
                        }
                        identity_resolution::UnmergeLinkKind::AccountContract => {
                            identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_ACCOUNT_CONTRACT
                        }
                        identity_resolution::UnmergeLinkKind::AccountDeal => {
                            identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_ACCOUNT_DEAL
                        }
                        identity_resolution::UnmergeLinkKind::AccountDocument => {
                            identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_ACCOUNT_DOCUMENT
                        }
                        identity_resolution::UnmergeLinkKind::AccountOrder => {
                            identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_ACCOUNT_ORDER
                        }
                        identity_resolution::UnmergeLinkKind::SupportCase => {
                            identity_wire::UnmergeLinkKind::UNMERGE_LINK_KIND_SUPPORT_CASE
                        }
                    }
                    .into(),
                    resource_id: link.resource_id,
                    party_id: link.party_id,
                    account_id: link.account_id,
                    resource_version: link.resource_version,
                    account_version: link.account_version,
                    ..Default::default()
                })
                .collect(),
            complete: review.complete,
            committed: review.committed,
            original_snapshot_available: snapshot.is_some(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: review.next,
                ..Default::default()
            })
            .into(),
            ..Default::default()
        };
        RpcResponse::ok(identity_wire::GetMergeOperationResponse {
            operation: Some(Self::merge_wire(&operation)).into(),
            confirmed_mutation: confirmed_mutation.into(),
            original_reference_snapshot: snapshot.into(),
            link_review: Some(link_review).into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn list_merge_operations_by_party(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, identity_wire::ListMergeOperationsByPartyRequest>,
    ) -> ServiceResult<identity_wire::ListMergeOperationsByPartyResponse> {
        let party = PartyV3Service::valid_id(req.party_id)?;
        let size = if req.page.page_size == 0 {
            25
        } else {
            req.page.page_size
        };
        if size > 100 {
            return Err(ConnectError::invalid_argument("page_size exceeds 100"));
        }
        let after = &req.page.page_token;
        if !after.is_empty() {
            PartyV3Service::valid_id(after)?;
        }
        let db = self.d1()?;
        if parties::stored(&db, &self.actor.tenant, party.as_str())
            .await
            .map_err(|_| ConnectError::unavailable("IDENTITY_PARTY_READ_UNAVAILABLE"))?
            .is_none()
        {
            return Err(ConnectError::not_found("IDENTITY_PARTY_NOT_FOUND"));
        }
        let (operations, next) = identity_resolution::list_merges(
            &db,
            &self.actor.tenant,
            party.as_str(),
            after,
            size as usize,
        )
        .await
        .map_err(|_| ConnectError::unavailable("IDENTITY_MERGE_LIST_UNAVAILABLE"))?;
        RpcResponse::ok(identity_wire::ListMergeOperationsByPartyResponse {
            operations: operations.iter().map(Self::merge_wire).collect(),
            page_info: Some(core_v2::PageInfo {
                next_page_token: next.unwrap_or_default(),
                ..Default::default()
            })
            .into(),
            ..Default::default()
        })
    }
    #[worker::send]
    async fn resolve_canonical_party(
        &self,
        _ctx: RequestContext,
        req: ServiceRequest<'_, identity_wire::ResolveCanonicalPartyRequest>,
    ) -> ServiceResult<identity_wire::ResolveCanonicalPartyResponse> {
        let party = PartyV3Service::valid_id(req.party_id)?;
        let db = self.d1()?;
        let resolution =
            identity_resolution::resolve_canonical(&db, &self.actor.tenant, party.as_str())
                .await
                .map_err(|_| ConnectError::unavailable("IDENTITY_MERGE_TOPOLOGY_UNAVAILABLE"))?
                .ok_or_else(|| ConnectError::not_found("IDENTITY_PARTY_NOT_FOUND"))?;
        RpcResponse::ok(identity_wire::ResolveCanonicalPartyResponse {
            requested_party_id: resolution.requested_party_ref().as_str().to_owned(),
            canonical_party_id: resolution.canonical_party_ref().as_str().to_owned(),
            party_path: resolution
                .party_path()
                .iter()
                .map(|p| p.as_str().to_owned())
                .collect(),
            merge_operation_path: resolution
                .merge_operation_path()
                .iter()
                .map(|o| o.as_str().to_owned())
                .collect(),
            ..Default::default()
        })
    }
}
