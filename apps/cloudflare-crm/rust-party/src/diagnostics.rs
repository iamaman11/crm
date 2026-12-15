//! Single diagnostic boundary for the existing native Worker.
//! Original domain owners keep SdkError and the D1 adapter owns commit facts.
//! Only this module serializes technical outcome events and maps SDK errors.
use super::connect_sales::proto::crm::core::v2 as core_v2;
use buffa::MessageName;
use connectrpc::{ConnectError, ErrorCode};
use crm_module_sdk::{ErrorCategory, SdkError};
use serde::Serialize;

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub(super) enum ReceiptUncertainty {
    AdapterFailed,
    StorageUnavailable,
    #[serde(rename = "RECEIPT_READ_FAILED")]
    ReadFailed,
    #[serde(rename = "RECEIPT_NOT_FOUND")]
    NotFound,
    #[serde(rename = "RECEIPT_DECODE_FAILED")]
    DecodeFailed,
}

#[derive(Debug, Clone, Copy, Serialize)]
#[serde(rename_all = "SCREAMING_SNAKE_CASE")]
pub(super) enum ReadFailureReason {
    AccessProviderFailed,
    InternalReadError,
    D1ReadFailed,
    SalesStateDecodeFailed,
    SalesMetricsCountOverflow,
    SalesMetricsMoneyOverflow,
    SalesMetricsWeightOverflow,
    SalesMetricsSnapshotTimeInvalid,
    SalesMetricsStageTimeInvalid,
    SalesMetricsStageTimeOverflow,
    SalesMetricsTaskFlagInvalid,
    SalesBoardCountInvalid,
    SalesBoardAmountOverflow,
    SalesBoardAmountCountOverflow,
}
impl From<worker::Error> for ReadFailureReason {
    fn from(_: worker::Error) -> Self {
        Self::D1ReadFailed
    }
}

impl ReadFailureReason {
    pub(super) fn dispatch(error: &worker::Error) -> Self {
        match error {
            worker::Error::D1(_) => Self::D1ReadFailed,
            _ => Self::InternalReadError,
        }
    }
}

#[derive(Debug, thiserror::Error)]
pub(super) enum MutationFailure {
    #[error(transparent)]
    Rejected(Box<SdkError>),
    #[error("{code}")]
    CommitUnconfirmed {
        code: &'static str,
        reason: ReceiptUncertainty,
    },
}

// An outer adapter error does not establish the outcome of an earlier attempt
// with the same key. Preserve the operation's safe code without guessing the
// stage or reporting a rejection that would release the pending intent.
pub(super) fn mutation_adapter_error(
    operation: &'static str,
    request_id: &str,
    code: &'static str,
) -> ConnectError {
    mutation_error(
        operation,
        request_id,
        MutationFailure::CommitUnconfirmed {
            code,
            reason: ReceiptUncertainty::AdapterFailed,
        },
    )
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum Outcome {
    Committed,
    Replayed,
    Rejected,
    Unconfirmed,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum Phase {
    Access,
    Diagnostics,
    #[serde(rename = "domain_d1")]
    DomainD1,
    Receipt,
    Result,
    SalesDealList,
    SalesDealRead,
    SalesHistoryOwner,
    SalesHistoryRead,
    SalesMetrics,
    SalesPipelineRead,
    SalesPipelineReceiptDecode,
    SalesPipelineReceiptLookup,
    SalesPortfolio,
    SalesReceiptLookup,
    SalesStageList,
    SalesViewRead,
    SalesViewReceiptDecode,
    SalesViewReceiptLookup,
}

#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum AutomationFailureStage {
    ClaimWrite,
    RunRead,
    ListPrepare,
    ListQuery,
    ListDecode,
    ActionEvidenceDecode,
    GraphIntentsDecode,
    ActionEvidenceValidate,
    ScheduledTenant,
    ScheduledEffect,
}

#[derive(Serialize)]
#[serde(tag = "event")]
enum Event<'a> {
    #[serde(rename = "crm.native.request")]
    Request {
        request_id: &'a str,
        operation: &'a str,
        phase: Phase,
        status: u16,
        error_code: Option<&'a str>,
        duration_ms: u64,
    },
    #[serde(rename = "crm.native.read.failure")]
    ReadFailure {
        request_id: &'a str,
        phase: Phase,
        reason: ReadFailureReason,
    },
    #[serde(rename = "crm.native.search.read")]
    SearchRead {
        operation: &'static str,
        request_id: &'a str,
        page_size: u32,
        fetched_rows: usize,
        d1_rows_read: Option<usize>,
        d1_duration_ms: Option<f64>,
    },
    #[serde(rename = "crm.native.automation.failure")]
    AutomationFailure {
        stage: AutomationFailureStage,
        reason: &'static str,
    },
    #[serde(rename = "crm.native.privacy.completion.write_failure")]
    PrivacyCompletionWriteFailure {
        request_id: &'a str,
        reason: &'static str,
    },
    #[serde(rename = "crm.native.mutation.outcome")]
    Mutation {
        operation: &'static str,
        phase: Phase,
        request_id: &'a str,
        outcome: Outcome,
        #[serde(skip_serializing_if = "Option::is_none")]
        original_request_id: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        version: Option<i64>,
        #[serde(skip_serializing_if = "Option::is_none")]
        // Raw D1Result.meta().changes for the primary write statement, not a Deal count.
        d1_statement_changes: Option<usize>,
        #[serde(skip_serializing_if = "Option::is_none")]
        domain_code: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        connect_code: Option<ErrorCode>,
        #[serde(skip_serializing_if = "Option::is_none")]
        reason: Option<ReceiptUncertainty>,
    },
}

fn emit(event: Event<'_>) {
    // Closed event shapes: no SQL, request payload, identity, credentials or
    // raw provider error are accepted by this production logging boundary.
    worker::console_log!("{}", serde_json::json!(event));
}

// Only fixed guard codes cross the diagnostic boundary. Never emit the
// raw SQLite/Worker error (it may contain tenant data or SQL bindings).
fn privacy_completion_failure_reason(message: &str) -> &'static str {
    const GUARDS: &[&str] = &[
        "EXPORT_ROW_PRIVACY_CASE_INVALID",
        "EXPORT_ROW_PRIVACY_EVIDENCE_INVALID",
        "EXPORT_ROW_PRIVACY_COMPLETION_REQUIRED",
        "EXPORT_ROW_PRIVACY_EVIDENCE_UNCONFIRMED",
        "EXPORT_ROW_PRIVACY_STAGE_UNCONFIRMED",
        "EXPORT_ROW_PRIVACY_CHUNK_UNCONFIRMED",
        "EXPORT_ROW_PRIVACY_ARTIFACT_UNCONFIRMED",
        "CUSTOMER_DATA_EXPORT_STAGE_IMMUTABLE",
        "CUSTOMER_DATA_EXPORT_CHUNK_IMMUTABLE",
        "SOURCE_PRIVACY_CASE_INVALID",
        "SOURCE_PRIVACY_CONTENT_CHANGED",
        "SOURCE_PRIVACY_JOB_EVIDENCE_INVALID",
        "SOURCE_PRIVACY_ALIAS_EVIDENCE_INVALID",
        "SOURCE_PRIVACY_COMPLETION_REQUIRED",
        "SOURCE_PRIVACY_EVIDENCE_UNCONFIRMED",
        "SOURCE_PRIVACY_ROWS_UNCONFIRMED",
        "SOURCE_PRIVACY_CHUNKS_UNCONFIRMED",
        "CUSTOMER_DATA_SOURCE_CHUNK_IMMUTABLE",
        "CUSTOMER_DATA_SOURCE_PRIVACY_STALE",
        "CUSTOMER_DATA_EXPORT_PRIVACY_STALE",
        "FIXTURE_IMPORT_MINIMIZE_ABORT",
        "FIXTURE_SOURCE_MINIMIZE_ABORT",
        "FIXTURE_HEADER_DISPOSE_ABORT",
    ];
    for &code in GUARDS {
        if message.contains(code) {
            return code;
        }
    }
    if message.contains("FOREIGN KEY constraint failed") {
        "D1_FOREIGN_KEY_CONSTRAINT"
    } else if message.contains("CHECK constraint failed") {
        "D1_CHECK_CONSTRAINT"
    } else if message.contains("UNIQUE constraint failed") {
        "D1_UNIQUE_CONSTRAINT"
    } else if message.contains("NOT NULL constraint failed") {
        "D1_NOT_NULL_CONSTRAINT"
    } else if message.contains("no such column") {
        "D1_COLUMN_NOT_FOUND"
    } else if message.contains("too large") || message.contains("too complex") {
        "D1_STATEMENT_LIMIT"
    } else {
        "D1_WRITE_FAILURE_UNCLASSIFIED"
    }
}

fn automation_failure_reason(message: &str) -> &'static str {
    // Match only fixed owner/SQLite codes; never return the input message.
    const CODES: &[&str] = &[
        "ACTIVITIES_AUTOMATION_ACTION_EVIDENCE_MISMATCH",
        "ACTIVITIES_AUTOMATION_D1_UNAVAILABLE",
        "AUTOMATION_SCHEDULED_CLAIM_UNCONFIRMED",
        "AUTOMATION_SCHEDULED_SOURCE_IDENTITY_MISMATCH",
        "AUTOMATION_ACTION_INTENT_MISMATCH",
        "AUTOMATION_GRAPH_CLAIM_INVALID",
        "AUTOMATION_CHANGE_CADENCE_CLAIM_INVALID",
        "AUTOMATION_DOCUMENT_CLAIM_INVALID",
        "AUTOMATION_DOCUMENT_CHANGE_CLAIM_INVALID",
        "AUTOMATION_CONTACT_CLAIM_INVALID",
        "AUTOMATION_PUBLICATION_CLAIM_INVALID",
        "AUTOMATION_WEB_CHAT_CLAIM_INVALID",
        "AUTOMATION_ACTION_NOT_ACQUIRED",
        "AUTOMATION_ATTEMPT_NOT_ACQUIRED",
        "AUTOMATION_ACTION_CONFIRMATION_UNCONFIRMED",
        "AUTOMATION_ACTION_FAILURE_UNCONFIRMED",
        "AUTOMATION_GRAPH_RELEASE_UNCONFIRMED",
        "AUTOMATION_RUN_WRITE_UNCONFIRMED",
        "AUTOMATION_RUN_RECEIPT_NOT_CONFIRMED",
        "AUTOMATION_TASK_RECEIPT_REQUIRED",
        "AUTOMATION_ACTION_ADMISSION_INVALID",
        "COMMUNICATIONS_WEB_CHAT_REPLY_QUEUE_FENCE",
        "AUTOMATION_WEB_CHAT_BEGIN_FENCE",
    ];
    for &code in CODES {
        if message.contains(code) {
            return code;
        }
    }
    let lower = message.to_ascii_lowercase();
    if lower.contains("expression tree is too large") {
        "D1_EXPRESSION_DEPTH"
    } else if lower.contains("too many terms in compound select") {
        "D1_COMPOUND_SELECT_LIMIT"
    } else if lower.contains("too many arguments") {
        "D1_FUNCTION_ARGUMENT_LIMIT"
    } else if lower.contains("no such column") {
        "D1_COLUMN_NOT_FOUND"
    } else if lower.contains("no such table") {
        "D1_TABLE_NOT_FOUND"
    } else if lower.contains("foreign key constraint failed") {
        "D1_FOREIGN_KEY_CONSTRAINT"
    } else if lower.contains("check constraint failed") {
        "D1_CHECK_CONSTRAINT"
    } else if lower.contains("unique constraint failed") {
        "D1_UNIQUE_CONSTRAINT"
    } else if lower.contains("not null constraint failed") {
        "D1_NOT_NULL_CONSTRAINT"
    } else if lower.contains("invalid type") || lower.contains("missing field") {
        "AUTOMATION_ROW_SHAPE_INVALID"
    } else if lower.contains("too large") || lower.contains("too complex") {
        "D1_STATEMENT_LIMIT"
    } else {
        "AUTOMATION_FAILURE_UNCLASSIFIED"
    }
}

pub(super) fn automation_failure(stage: AutomationFailureStage, message: &str) {
    emit(Event::AutomationFailure {
        stage,
        reason: automation_failure_reason(message),
    });
}

pub(super) fn privacy_completion_write_failure(request_id: &str, error: &worker::Error) {
    emit(Event::PrivacyCompletionWriteFailure {
        request_id,
        reason: privacy_completion_failure_reason(&error.to_string()),
    });
}

pub(super) fn request(
    request_id: &str,
    operation: &str,
    phase: Phase,
    status: u16,
    error_code: Option<&str>,
    duration_ms: u64,
) {
    emit(Event::Request {
        request_id,
        operation,
        phase,
        status,
        error_code,
        duration_ms,
    });
}

// Actual primary read statement metadata; no query, tenant or record contents.
pub(super) fn search_read(
    operation: &'static str,
    request_id: &str,
    page_size: u32,
    fetched_rows: usize,
    result: &worker::D1Result,
) {
    let meta = result.meta().ok().flatten();
    emit(Event::SearchRead {
        operation,
        request_id,
        page_size,
        fetched_rows,
        d1_rows_read: meta.as_ref().and_then(|v| v.rows_read),
        d1_duration_ms: meta.and_then(|v| v.duration),
    });
}

pub(super) fn read_failure(request_id: &str, phase: Phase, reason: ReadFailureReason) {
    emit(Event::ReadFailure {
        request_id,
        phase,
        reason,
    });
}

pub(super) fn read_error(request_id: &str, error: &worker::Error) -> ConnectError {
    read_failure(
        request_id,
        Phase::DomainD1,
        ReadFailureReason::dispatch(error),
    );
    ConnectError::internal("INTERNAL_ERROR")
}

// Outer adapter errors are raised before the D1 write is submitted.
// Receipt lookup failure is handled explicitly by the adapter as uncertain.
// A retry of an already uncertain UI intent still retains that intent.
pub(super) fn mutation_preparation_failure(
    operation: &'static str,
    request_id: &str,
) -> ConnectError {
    let code = "SALES_WRITE_PREPARATION_FAILED";
    mutation_error(
        operation,
        request_id,
        MutationFailure::Rejected(Box::new(SdkError::new(
            code,
            ErrorCategory::Unavailable,
            true,
            "The current write was not submitted.",
        ))),
    )
}

pub(super) fn receipt(
    operation: &'static str,
    request_id: &str,
    original_request_id: Option<&str>,
    version: i64,
    replayed: bool,
    d1_statement_changes: Option<usize>,
) -> core_v2::MutationReceipt {
    emit(Event::Mutation {
        operation,
        phase: Phase::Receipt,
        request_id,
        outcome: if replayed {
            Outcome::Replayed
        } else {
            Outcome::Committed
        },
        original_request_id,
        version: Some(version),
        d1_statement_changes,
        domain_code: None,
        connect_code: None,
        reason: None,
    });
    core_v2::MutationReceipt {
        request_id: request_id.to_owned(),
        resource_version: version,
        replayed,
        original_request_id: original_request_id.map(str::to_owned),
        ..Default::default()
    }
}

fn sdk_connect(error: &SdkError) -> ConnectError {
    let code = &error.code;
    match error.category {
        ErrorCategory::InvalidArgument => ConnectError::invalid_argument(code),
        ErrorCategory::Authentication => ConnectError::unauthenticated(code),
        ErrorCategory::Authorization => ConnectError::permission_denied(code),
        ErrorCategory::Conflict => ConnectError::aborted(code),
        ErrorCategory::NotFound => ConnectError::not_found(code),
        ErrorCategory::RateLimit => ConnectError::resource_exhausted(code),
        ErrorCategory::Dependency | ErrorCategory::Unavailable => ConnectError::unavailable(code),
        ErrorCategory::Internal => ConnectError::internal(code),
    }
}

pub(super) fn mutation_error(
    operation: &'static str,
    request_id: &str,
    failure: MutationFailure,
) -> ConnectError {
    let (error, code, outcome, wire_outcome, field_violations, reason) = match failure {
        MutationFailure::Rejected(failure) => {
            let error = sdk_connect(&failure);
            let fields = failure
                .field_violations
                .into_iter()
                .map(|field| core_v2::FieldViolation {
                    field_path: field.field.as_str().to_owned(),
                    description: field.safe_message,
                    ..Default::default()
                })
                .collect();
            (
                error,
                failure.code,
                Outcome::Rejected,
                core_v2::MutationCommitOutcome::Rejected,
                fields,
                None,
            )
        }
        MutationFailure::CommitUnconfirmed { code, reason } => (
            ConnectError::unavailable(code),
            code.to_owned(),
            Outcome::Unconfirmed,
            core_v2::MutationCommitOutcome::Unconfirmed,
            Vec::new(),
            Some(reason),
        ),
    };
    emit(Event::Mutation {
        operation,
        phase: Phase::Result,
        request_id,
        outcome,
        original_request_id: None,
        version: None,
        d1_statement_changes: None,
        domain_code: Some(&code),
        connect_code: Some(error.code),
        reason,
    });
    let detail = core_v2::DomainErrorDetail {
        domain_code: code,
        field_violations,
        request_id: request_id.to_owned(),
        commit_outcome: wire_outcome.into(),
        ..Default::default()
    };
    error.with_detail(connectrpc::ErrorDetail::from_message(
        core_v2::DomainErrorDetail::FULL_NAME,
        &detail,
    ))
}

fn fallback_write_outcome(
    code: ErrorCode,
    before_dispatch: bool,
) -> core_v2::MutationCommitOutcome {
    if before_dispatch
        || matches!(
            code,
            ErrorCode::InvalidArgument
                | ErrorCode::NotFound
                | ErrorCode::AlreadyExists
                | ErrorCode::PermissionDenied
                | ErrorCode::FailedPrecondition
                | ErrorCode::Aborted
                | ErrorCode::OutOfRange
                | ErrorCode::Unauthenticated
                | ErrorCode::Unimplemented
        )
    {
        core_v2::MutationCommitOutcome::Rejected
    } else {
        core_v2::MutationCommitOutcome::Unconfirmed
    }
}

/// Every write uses the same protobuf outcome, including errors raised before
/// the owner runs. Preserve stronger owner evidence when it is available.
pub(super) fn wire_write_error(
    error: ConnectError,
    request_id: &str,
    before_dispatch: bool,
) -> ConnectError {
    if error
        .details
        .iter()
        .any(|d| d.type_url == core_v2::DomainErrorDetail::FULL_NAME)
    {
        return error;
    }
    let outcome = fallback_write_outcome(error.code, before_dispatch);
    // Fallback classification comes only from the typed Connect code.
    let domain_code = error.code.as_str().to_ascii_uppercase();
    let detail = core_v2::DomainErrorDetail {
        request_id: request_id.to_owned(),
        domain_code,
        commit_outcome: outcome.into(),
        ..Default::default()
    };
    error.with_detail(connectrpc::ErrorDetail::from_message(
        core_v2::DomainErrorDetail::FULL_NAME,
        &detail,
    ))
}

/// Read-only automation validation exposes only known owner codes, never raw
/// error text or a mutation outcome. The client correlates the detail to the
/// same signed request header before localizing it.
pub(super) fn wire_automation_read_error(error: ConnectError, request_id: &str) -> ConnectError {
    if error
        .details
        .iter()
        .any(|d| d.type_url == core_v2::DomainErrorDetail::FULL_NAME)
    {
        return error;
    }
    let Some(code) = error.message.as_deref() else {
        return error;
    };
    if !matches!(
        code,
        "ACTIVITIES_AUTOMATION_RULE_INVALID"
            | "ACTIVITIES_AUTOMATION_ACTION_CYCLE"
            | "ACTIVITIES_AUTOMATION_ACTION_DUPLICATE"
            | "ACTIVITIES_AUTOMATION_ACTION_DEPENDENCY_INVALID"
            | "ACTIVITIES_AUTOMATION_ACTION_INVALID"
            | "ACTIVITIES_AUTOMATION_GROUP_SOURCE_INVALID"
            | "AUTOMATION_ACTION_SOURCE_INVALID"
            | "ACTIVITIES_ASSIGNEE_NOT_ENROLLED"
            | "ACTIVITIES_AUTOMATION_ASSIGNEE_NOT_ACTIVE"
            | "AUTOMATION_DEFINITION_DIGEST_MISMATCH"
            | "AUTOMATION_WAIT_CALENDAR_NOT_FOUND"
            | "ACTIVITIES_AUTOMATION_RULE_VERSION_CONFLICT"
            | "AUTOMATION_PROCESS_TEXT_LENGTH_INVALID"
            | "AUTOMATION_PROCESS_NUMBER_RANGE_INVALID"
    ) {
        return error;
    }
    let detail = core_v2::DomainErrorDetail {
        request_id: request_id.to_owned(),
        domain_code: code.to_owned(),
        ..Default::default()
    };
    error.with_detail(connectrpc::ErrorDetail::from_message(
        core_v2::DomainErrorDetail::FULL_NAME,
        &detail,
    ))
}

/// Build a single read-only tenant probe statement from identifiers discovered
/// in the live CRM schema. Only the two supported tenant keys and the global
/// tenant root are allowed; caller-controlled SQL identifiers are never accepted.
pub(super) fn tenant_probe_sql(probes: &[(String, String)]) -> Option<String> {
    if probes.is_empty() {
        return None;
    }
    let mut seen = std::collections::BTreeSet::new();
    let mut statements = Vec::with_capacity(probes.len());
    for (table, column) in probes {
        let safe_table = table.starts_with("crm_")
            && table
                .bytes()
                .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'_');
        let safe_column = matches!(column.as_str(), "tenant" | "tenant_id")
            || (table == "crm_tenants" && column == "id");
        if !safe_table || !safe_column || !seen.insert(table.as_str()) {
            return None;
        }
        statements.push(format!(
            "SELECT '{table}' AS table_name, EXISTS(SELECT 1 FROM \"{table}\" WHERE \"{column}\" = ? LIMIT 1) AS tenant_visible"
        ));
    }
    Some(statements.join(" UNION ALL "))
}

/// Compare the live ordered table names to the canonical release table-set digest.
/// Names are restricted to ASCII CRM identifiers by the tenant probe validator.
pub(super) fn table_set_matches(names: &[String], expected: Option<&str>) -> bool {
    use sha2::{Digest, Sha256};
    let mut sorted = names.to_vec();
    sorted.sort_unstable();
    let digest = format!("{:x}", Sha256::digest(sorted.join("\n").as_bytes()));
    expected == Some(digest.as_str())
}

/// Count the owners that are actually attached to registered Connect methods.
pub(super) fn module_owner_counts(
    owners: &std::collections::BTreeMap<String, &'static str>,
) -> std::collections::BTreeMap<&'static str, usize> {
    let mut counts = std::collections::BTreeMap::new();
    for owner in owners.values() {
        *counts.entry(*owner).or_insert(0) += 1;
    }
    counts
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn doctor_tenant_probe_sql_is_parameterized_and_uses_one_probe_per_table() {
        let probes = vec![
            ("crm_party_records".to_owned(), "tenant".to_owned()),
            ("crm_audit".to_owned(), "tenant_id".to_owned()),
            ("crm_tenants".to_owned(), "id".to_owned()),
        ];
        let sql = tenant_probe_sql(&probes).unwrap();
        assert_eq!(sql.matches(" = ? LIMIT 1").count(), 3);
        assert!(sql.contains("FROM \"crm_party_records\" WHERE \"tenant\" = ?"));
        assert!(sql.contains("FROM \"crm_audit\" WHERE \"tenant_id\" = ?"));
        assert!(sql.contains("FROM \"crm_tenants\" WHERE \"id\" = ?"));
    }

    #[test]
    fn doctor_tenant_probe_sql_rejects_untrusted_or_duplicate_identifiers() {
        assert!(tenant_probe_sql(&[]).is_none());
        assert!(
            tenant_probe_sql(&[(
                "crm_party_records; DROP TABLE crm_users".to_owned(),
                "tenant".to_owned(),
            )])
            .is_none()
        );
        assert!(
            tenant_probe_sql(&[(
                "crm_party_records".to_owned(),
                "tenant; DROP TABLE crm_users".to_owned(),
            )])
            .is_none()
        );
        assert!(
            tenant_probe_sql(&[
                ("crm_party_records".to_owned(), "tenant".to_owned()),
                ("crm_party_records".to_owned(), "tenant_id".to_owned()),
            ])
            .is_none()
        );
    }

    #[test]
    fn doctor_table_set_requires_the_release_digest() {
        use sha2::{Digest, Sha256};
        let digest = format!("{:x}", Sha256::digest(b"crm_audit\ncrm_tenants"));
        let names = vec!["crm_tenants".into(), "crm_audit".into()];
        assert!(table_set_matches(&names, Some(&digest)));
        assert!(!table_set_matches(&names, None));
        assert!(!table_set_matches(&["crm_tenants".into()], Some(&digest)));
        assert!(!table_set_matches(
            &["crm_tenants".into(), "crm_other".into()],
            Some(&digest)
        ));
    }

    #[test]
    fn module_owner_inventory_counts_only_registered_method_owners() {
        let owners = std::collections::BTreeMap::from([
            (
                "/crm.parties.v3.PartyService/GetParty".to_owned(),
                "crm.parties",
            ),
            (
                "/crm.parties.v3.PartyService/ListParties".to_owned(),
                "crm.parties",
            ),
            ("/crm.sales.v2.DealService/GetDeal".to_owned(), "crm.sales"),
        ]);
        let counts = module_owner_counts(&owners);
        assert_eq!(counts.get("crm.parties"), Some(&2));
        assert_eq!(counts.get("crm.sales"), Some(&1));
        assert_eq!(counts.len(), 2);
        assert_eq!(counts.values().sum::<usize>(), owners.len());
    }

    #[test]
    fn sdk_categories_preserve_the_connect_code() {
        for (category, expected) in [
            (ErrorCategory::InvalidArgument, ErrorCode::InvalidArgument),
            (ErrorCategory::Authentication, ErrorCode::Unauthenticated),
            (ErrorCategory::Authorization, ErrorCode::PermissionDenied),
            (ErrorCategory::Conflict, ErrorCode::Aborted),
            (ErrorCategory::NotFound, ErrorCode::NotFound),
            (ErrorCategory::RateLimit, ErrorCode::ResourceExhausted),
            (ErrorCategory::Dependency, ErrorCode::Unavailable),
            (ErrorCategory::Unavailable, ErrorCode::Unavailable),
            (ErrorCategory::Internal, ErrorCode::Internal),
        ] {
            let failure = SdkError::new("TYPED_CODE", category, false, "private-fixture");
            let error = sdk_connect(&failure);
            assert_eq!(error.code, expected);
            assert_eq!(error.message.as_deref(), Some("TYPED_CODE"));
        }
    }

    #[test]
    fn automation_failure_diagnostic_never_emits_raw_error() {
        let reason = automation_failure_reason(
            "D1_ERROR: AUTOMATION_WEB_CHAT_CLAIM_INVALID: private-fixture",
        );
        let value = serde_json::to_value(Event::AutomationFailure {
            stage: AutomationFailureStage::ClaimWrite,
            reason,
        })
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "event": "crm.native.automation.failure",
                "stage": "claim_write",
                "reason": "AUTOMATION_WEB_CHAT_CLAIM_INVALID"
            })
        );
        assert_eq!(
            automation_failure_reason("Expression tree is too large (maximum depth 100)"),
            "D1_EXPRESSION_DEPTH"
        );
        assert_eq!(
            automation_failure_reason("invalid type: null, expected i64"),
            "AUTOMATION_ROW_SHAPE_INVALID"
        );
        assert_eq!(
            automation_failure_reason("private-fixture"),
            "AUTOMATION_FAILURE_UNCLASSIFIED"
        );
    }

    #[test]
    fn privacy_completion_failure_diagnostic_is_closed_and_correlated() {
        let reason = privacy_completion_failure_reason(
            "D1_ERROR: SOURCE_PRIVACY_ALIAS_EVIDENCE_INVALID: private-fixture",
        );
        let value = serde_json::to_value(Event::PrivacyCompletionWriteFailure {
            request_id: "request-1",
            reason,
        })
        .unwrap();
        assert_eq!(
            value,
            serde_json::json!({
                "event": "crm.native.privacy.completion.write_failure",
                "request_id": "request-1",
                "reason": "SOURCE_PRIVACY_ALIAS_EVIDENCE_INVALID"
            })
        );
        assert_eq!(
            privacy_completion_failure_reason("CHECK constraint failed: private-fixture"),
            "D1_CHECK_CONSTRAINT"
        );
        assert_eq!(
            privacy_completion_failure_reason("private-fixture"),
            "D1_WRITE_FAILURE_UNCLASSIFIED"
        );
    }

    #[test]
    fn read_event_preserves_safe_typed_reason_and_correlation() {
        let event = Event::ReadFailure {
            request_id: "request-1",
            phase: Phase::SalesMetrics,
            reason: ReadFailureReason::D1ReadFailed,
        };
        let value = serde_json::to_value(event).unwrap();
        assert_eq!(value["request_id"], "request-1");
        assert_eq!(value["phase"], "sales_metrics");
        assert_eq!(value["reason"], "D1_READ_FAILED");
        let source = worker::Error::RustError("private-fixture".into());
        let internal = serde_json::to_value(Event::ReadFailure {
            request_id: "request-2",
            phase: Phase::DomainD1,
            reason: ReadFailureReason::dispatch(&source),
        })
        .unwrap();
        assert_eq!(internal["reason"], "INTERNAL_READ_ERROR");
        assert_eq!(
            internal,
            serde_json::json!({
                "event": "crm.native.read.failure",
                "request_id": "request-2",
                "phase": "domain_d1",
                "reason": "INTERNAL_READ_ERROR"
            })
        );
    }

    #[test]
    fn automation_read_detail_is_correlated_and_has_no_mutation_outcome() {
        let error = wire_automation_read_error(
            ConnectError::invalid_argument("ACTIVITIES_AUTOMATION_RULE_INVALID"),
            "request-1",
        );
        let expected = connectrpc::ErrorDetail::from_message(
            core_v2::DomainErrorDetail::FULL_NAME,
            &core_v2::DomainErrorDetail {
                request_id: "request-1".into(),
                domain_code: "ACTIVITIES_AUTOMATION_RULE_INVALID".into(),
                ..Default::default()
            },
        );
        assert_eq!(error.code, ErrorCode::InvalidArgument);
        assert_eq!(error.details.len(), 1);
        assert_eq!(error.details[0].value, expected.value);
        assert!(error.details[0].debug.is_none());
        let unknown =
            wire_automation_read_error(ConnectError::invalid_argument("PRIVATE"), "request-1");
        assert!(unknown.details.is_empty());
    }

    #[test]
    fn fallback_outcome_is_based_on_code_and_dispatch_boundary() {
        assert_eq!(
            fallback_write_outcome(ErrorCode::Aborted, false),
            core_v2::MutationCommitOutcome::Rejected
        );
        assert_eq!(
            fallback_write_outcome(ErrorCode::Internal, false),
            core_v2::MutationCommitOutcome::Unconfirmed
        );
        assert_eq!(
            fallback_write_outcome(ErrorCode::Internal, true),
            core_v2::MutationCommitOutcome::Rejected
        );
    }

    #[test]
    fn wire_detail_carries_a_typed_outcome_and_keeps_stronger_owner_evidence() {
        let detail = |domain_code: &str, outcome: core_v2::MutationCommitOutcome| {
            connectrpc::ErrorDetail::from_message(
                core_v2::DomainErrorDetail::FULL_NAME,
                &core_v2::DomainErrorDetail {
                    request_id: "request-1".into(),
                    domain_code: domain_code.into(),
                    commit_outcome: outcome.into(),
                    ..Default::default()
                },
            )
        };
        let fallback =
            wire_write_error(ConnectError::internal("UNTRUSTED_TEXT"), "request-1", false);
        let expected = detail("INTERNAL", core_v2::MutationCommitOutcome::Unconfirmed);
        assert_eq!(fallback.details.len(), 1);
        assert_eq!(fallback.details[0].type_url, expected.type_url);
        assert_eq!(fallback.details[0].value, expected.value);
        assert!(fallback.details[0].debug.is_none());

        let owner = detail(
            "TYPED_OWNER_CONFLICT",
            core_v2::MutationCommitOutcome::Rejected,
        );
        let expected = owner.value.clone();
        let preserved = wire_write_error(
            ConnectError::aborted("LOCALIZED_TEXT").with_detail(owner),
            "request-1",
            false,
        );
        assert_eq!(preserved.details.len(), 1);
        assert_eq!(preserved.details[0].value, expected);
    }
}
