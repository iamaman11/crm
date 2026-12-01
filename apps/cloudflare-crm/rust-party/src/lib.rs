//! Sole native workers-rs CRM entrypoint, linked to the original crm-parties owner.
//! Both builds verify Cloudflare Access; native-ci isolates remaining fault probes.
use serde::Deserialize;
use serde_json::{Value, json};
use wasm_bindgen::JsValue;
use worker::*;

#[cfg(feature = "native")]
mod parties;

#[cfg(feature = "native")]
mod access;
#[cfg(feature = "native")]
mod access_members;
#[cfg(feature = "native")]
mod access_teams;
#[cfg(feature = "native")]
mod account_overview;
#[cfg(feature = "native")]
mod accounts;
#[cfg(feature = "native")]
mod activity_automation;
#[cfg(feature = "native")]
mod activity_interactions;
mod activity_scheduled;
#[cfg(feature = "native")]
mod activity_tasks;
#[cfg(feature = "native")]
mod catalog;
#[cfg(feature = "native")]
mod connect_sales;
#[cfg(feature = "native")]
mod consents;
#[cfg(feature = "native")]
mod contact_points;
#[cfg(feature = "native")]
mod customer_data_operations;
#[cfg(feature = "native")]
mod customer_data_operations_jobs;
#[cfg(feature = "native")]
mod customer_enrichment;
#[cfg(feature = "native")]
mod customer_privacy;
#[cfg(feature = "native")]
mod customer_success;
#[cfg(feature = "native")]
mod d1_write;
#[cfg(feature = "native")]
mod data_quality;
#[cfg(feature = "native")]
mod diagnostics;
#[cfg(feature = "native")]
mod identity_resolution;
#[cfg(feature = "native")]
mod knowledge;
#[cfg(feature = "native")]
mod orders;
#[cfg(feature = "native-ci")]
mod original_domain_probe;
#[cfg(feature = "native")]
mod party_relationships;
#[cfg(feature = "native")]
mod sales_activities_link;
#[cfg(feature = "native")]
mod sales_contract;
#[cfg(feature = "native")]
mod sales_deals;
#[cfg(feature = "native")]
mod sales_leads;
#[cfg(feature = "native")]
mod sales_performance;
#[cfg(feature = "native")]
mod sales_pipelines;
#[cfg(feature = "native")]
mod sales_quotes;
mod sales_routing;
#[cfg(feature = "native")]
mod sales_territories;
#[cfg(feature = "native")]
mod sales_views;
#[cfg(feature = "native")]
mod support_cases;
#[cfg(feature = "native")]
mod support_depth;
#[cfg(feature = "native")]
mod support_sla;

fn native_request_id() -> Result<String> {
    use js_sys::{Function, Reflect};
    use wasm_bindgen::JsCast;
    let crypto = Reflect::get(&js_sys::global(), &JsValue::from_str("crypto"))
        .map_err(|_| worker::Error::RustError("crypto unavailable".into()))?;
    let func = Reflect::get(&crypto, &JsValue::from_str("randomUUID"))
        .map_err(|_| worker::Error::RustError("randomUUID unavailable".into()))?
        .dyn_into::<Function>()
        .map_err(|_| worker::Error::RustError("crypto.randomUUID unavailable".into()))?;
    func.call0(&crypto)
        .map_err(|_| worker::Error::RustError("request_id generation failed".into()))?
        .as_string()
        .ok_or_else(|| worker::Error::RustError("invalid request_id".into()))
}

fn response(body: Value, status: u16) -> Result<Response> {
    Ok(Response::from_json(&body)?.with_status(status))
}
fn error(code: &str, status: u16) -> Result<Response> {
    let mut reply = response(json!({"code": code, "error": code}), status)?;
    reply.headers_mut().set("x-crm-error-code", code)?;
    Ok(reply)
}
#[cfg(feature = "native")]
fn rpc_error(error: connectrpc::ConnectError) -> Result<Response> {
    // Unary binary Connect errors use the library's standard JSON envelope.
    let mut reply =
        Response::from_bytes(error.to_json().to_vec())?.with_status(error.http_status().as_u16());
    reply
        .headers_mut()
        .set("content-type", "application/json")?;
    reply
        .headers_mut()
        .set("x-crm-error-code", error.code.as_str())?;
    Ok(reply)
}
fn now_nanos() -> i64 {
    (Date::now().as_millis() as i64).saturating_mul(1_000_000)
}
fn bind(db: &D1Database, sql: &str, values: &[JsValue]) -> Result<worker::d1::D1PreparedStatement> {
    db.prepare(sql).bind(values)
}
#[cfg(feature = "native")]
#[derive(Deserialize)]
struct SchemaCount {
    present: i64,
}

#[cfg(feature = "native")]
async fn native_doctor(env: Env, actor: &access::Actor, request_id: &str) -> Result<Response> {
    let tenant = &actor.tenant;
    // A truthful live, read-only diagnostic: this probes the active Rust
    // runtime and current D1 tables. CI/browser/Logs proof remains a separate
    // protected release artifact, never an invented live health result.
    const EXPECTED: &[&str] = &[
        "crm_tenants",
        "crm_users",
        "crm_audit",
        "crm_party_records",
        "crm_party_receipts",
        "crm_account_records",
        "crm_account_receipts",
        "crm_contact_point_records",
        "crm_contact_point_receipts",
        "crm_party_relationship_records",
        "crm_party_relationship_receipts",
        "crm_activity_automation_source_events",
        "crm_activity_automation_rules",
        "crm_activity_automation_rule_receipts",
        "crm_activity_automation_rule_versions",
        "crm_activity_automation_runs",
        "crm_activity_task_records",
        "crm_activity_task_receipts",
        "crm_sales_deal_records",
        "crm_sales_deal_receipts",
        "crm_sales_pipeline_records",
        "crm_sales_pipeline_receipts",
        "crm_consent_records",
        "crm_consent_receipts",
        "crm_sales_link_delivery_records",
        "crm_privacy_case_records",
        "crm_privacy_case_receipts",
        "crm_support_queues",
        "crm_support_cases",
        "crm_support_receipts",
        "crm_support_case_events",
        "crm_support_calendar_versions",
        "crm_support_sla_policy_versions",
        "crm_support_case_sla_events",
        "crm_support_sla_receipts",
        "crm_support_depth_receipts",
        "crm_support_case_relationship_events",
        "crm_support_swarm_events",
        "crm_support_suggestion_events",
        "crm_support_survey_versions",
        "crm_support_feedback_responses",
        "crm_party_import_receipts",
        "crm_party_import_sources",
        "crm_party_import_source_receipts",
        "crm_party_source_identities",
        "crm_enrichment_profiles",
        "crm_enrichment_mappings",
        "crm_enrichment_receipts",
        "crm_knowledge_articles",
        "crm_knowledge_revisions",
        "crm_knowledge_receipts",
        "crm_sales_quote_events",
        "crm_order_records",
        "crm_order_events",
        "crm_order_receipts",
    ];
    let db = env.d1("DB")?;
    let bindings: Vec<JsValue> = EXPECTED
        .iter()
        .map(|name| JsValue::from_str(name))
        .collect();
    let placeholders = EXPECTED.iter().map(|_| "?").collect::<Vec<_>>().join(",");
    let schema_query = format!(
        "SELECT COUNT(*) AS present FROM sqlite_master WHERE type='table' AND name IN ({placeholders})"
    );
    let row = bind(&db, &schema_query, &bindings)?
        .first::<SchemaCount>(None)
        .await?;
    let present = row.map_or(0, |value| value.present);
    let schema_ok = present == EXPECTED.len() as i64;
    let mut read_checks = serde_json::Map::new();
    let mut reads_ok = schema_ok;
    // Query each deployed UI owner's tenant scope directly, with real D1 reads.
    // Zero records is a valid empty workspace, not a failed health check.
    if schema_ok {
        for (module, table, column) in [
            ("parties", "crm_party_records", "tenant"),
            ("accounts", "crm_account_records", "tenant"),
            ("contact-points", "crm_contact_point_records", "tenant"),
            (
                "party-relationships",
                "crm_party_relationship_records",
                "tenant",
            ),
            ("activity-tasks", "crm_activity_task_records", "tenant"),
            ("sales-deals", "crm_sales_deal_records", "tenant"),
            ("sales-pipelines", "crm_sales_pipeline_records", "tenant"),
            ("orders", "crm_order_records", "tenant"),
            ("consents", "crm_consent_records", "tenant"),
            (
                "sales-activities-link",
                "crm_sales_link_delivery_records",
                "tenant",
            ),
            ("customer-privacy", "crm_privacy_case_records", "tenant"),
            ("support-cases", "crm_support_cases", "tenant"),
            (
                "customer-enrichment-profiles",
                "crm_enrichment_profiles",
                "tenant",
            ),
            (
                "customer-enrichment-mappings",
                "crm_enrichment_mappings",
                "tenant",
            ),
            ("knowledge", "crm_knowledge_revisions", "tenant"),
        ] {
            // Table and column names are compiled-in constants, not user input.
            let query = format!("SELECT COUNT(*) AS present FROM {table} WHERE {column} = ?");
            let count = match bind(&db, &query, &[JsValue::from_str(tenant)]) {
                Ok(statement) => statement
                    .first::<SchemaCount>(None)
                    .await
                    .ok()
                    .flatten()
                    .map(|x| x.present),
                Err(_) => None,
            };
            if count.is_none() {
                reads_ok = false;
            }
            read_checks.insert(
                module.into(),
                json!({
                    "status": if count.is_some() { "PASS" } else { "FAIL" },
                    "visible_records": count,
                    "scope": "verified_access_tenant"
                }),
            );
        }
    }
    // Real audit-schema probe; if request_id is absent, the doctor must fail,
    // even when all nine table names still exist.
    let audit_trace = if schema_ok {
        match bind(
            &db,
            "SELECT COUNT(request_id) AS present FROM crm_audit WHERE tenant_id = ?",
            &[JsValue::from_str(tenant)],
        ) {
            Ok(statement) => statement
                .first::<SchemaCount>(None)
                .await
                .ok()
                .flatten()
                .map(|x| x.present),
            Err(_) => None,
        }
    } else {
        None
    };
    let trace_ready = audit_trace.is_some();
    let worker_version = env
        .object_var::<Value>("CF_VERSION_METADATA")
        .ok()
        .and_then(|metadata| {
            metadata
                .get("id")
                .and_then(Value::as_str)
                .map(str::to_owned)
        });
    let source = env.var("GIT_SHA").ok().map(|value| value.to_string());
    let identity_ok = source.as_deref().is_some_and(|value| {
        value.len() == 40 && value.bytes().all(|byte| byte.is_ascii_hexdigit())
    }) && worker_version
        .as_deref()
        .is_some_and(|value| value.len() == 36);
    // Inspect the actual registered Connect handlers, not another route list.
    // The administrator can diagnose policy drift on the published binary;
    // ordinary viewers retain the existing tenant health projection.
    let (rpc, policy_ok) = compiled_rpc_inventory(env, actor, request_id);
    let healthy = schema_ok && reads_ok && trace_ready && identity_ok && policy_ok;
    response(
        json!({
            "application": "crm-dev",
            "runtime": "workers-rs",
            "entrypoint": "native-workers-rs",
            "rpc": if actor.role == "admin" {rpc} else {Value::Null},
            "source": source.unwrap_or_else(|| "NOT_AVAILABLE".into()),
            "worker_version": worker_version.unwrap_or_else(|| "NOT_AVAILABLE".into()),
            "release": { "source_version": if identity_ok {"PASS"} else {"FAIL"},
                "traffic_percentage": "EXTERNAL_CLOUDFLARE_DEPLOYMENTS_CHECK_REQUIRED",
                "native_only": true },
            "access": {"status": "PASS", "check": "signed JWT and enrolled tenant",
                "principal_scope": "verified_access_tenant"},
            "database": {"status": if schema_ok && reads_ok && trace_ready { "PASS" } else { "FAIL" },
                "tables": {"present": present, "expected": EXPECTED.len()},
                "tenant_reads": read_checks.clone(),
                "audit": {"request_id_column": if trace_ready { "PASS" } else { "FAIL" },
                    "tenant_audit_rows_with_id": audit_trace }},
            "modules": {
                "crm.parties": {"read": read_checks.get("parties"), "business_owner": "original-crm-parties"},
                "crm.customer-enrichment": {
                    "provider_profiles":read_checks.get("customer-enrichment-profiles"),
                    "mapping_versions":read_checks.get("customer-enrichment-mappings"),
                    "business_owner":"original-crm-customer-enrichment",
                    "ui":"REACT_CONFIG_CONNECTED",
                    "profile_mapping_publication":"ORIGINAL_DOMAIN_D1",
                    "provider_dispatch":"NOT_CONNECTED",
                    "suggestion_application":"NOT_CONNECTED",
                    "functional_cycle":"EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"},
                "crm.customer-privacy": {"read":read_checks.get("customer-privacy"),
                    "business_owner":"original-crm-customer-privacy",
                    "ui":"REACT_INTAKE_CONNECTED",
                    "draft_submit_cancel":"ORIGINAL_DOMAIN_D1",
                    "subject_verification":"NOT_CONNECTED",
                    "restriction_enforcement":"NOT_CONNECTED",
                    "erasure_execution":"NOT_CONNECTED",
                    "functional_cycle":"EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"},
                "crm.support": {"read":read_checks.get("support-cases"),
                    "business_owner":"original-crm-support",
                    "api":"native-workers-rs", "ui":"REACT_CASE_MANAGEMENT_CONNECTED",
                    "queues":"ORIGINAL_DOMAIN_D1", "case_history":"ORIGINAL_DOMAIN_D1",
                    "functional_cycle":"EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"},
                "crm.customer-data-operations": {"read":read_checks.get("parties"),
                    "business_owner":"original-crm-customer-data-operations",
                    "api":"ADMIN_BOUNDED_PARTY_CSV", "ui":"REACT_EXPORT",
                    "scope":"MAX_100_PARTIES_FAIL_CLOSED",
                    "export_job":"NOT_CONNECTED", "import":"BOUNDED_ATOMIC_CREATE_ONLY_CSV"},
                "crm.data-quality": {"read":read_checks.get("parties"),
                    "business_owner":"original-crm-data-quality",
                    "api":"READ_ONLY_PARTY_NAME_RULES", "ui":"READ_ONLY_NAME_REVIEW",
                    "rule_set":"BUILTIN_V1_NOT_TENANT_PERSISTED",
                    "findings":"NOT_CONNECTED", "completeness_score":"NOT_CONNECTED"},
                "crm.identity-resolution": {"read":read_checks.get("parties"),
                    "business_owner":"original-crm-identity-resolution",
                    "api":"READ_ONLY_PARTY_COMPARISON", "ui":"READ_ONLY_COMPARISON",
                    "candidate_search":"READ_ONLY_EXACT_RECORDED_EMAIL", "match_evidence":"NOT_CONNECTED",
                    "merge":"NOT_CONNECTED"},
                "crm.sales-activities-link": {"read":read_checks.get("sales-activities-link"),
                    "business_owner":"original-crm-sales-activities-link",
                    "api":"native-workers-rs","delivery":"SYNCHRONOUS_ATOMIC_D1",
                    "ui":"INTERNAL_LINK_NO_SCREEN",
                    "functional_cycle":"EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"},
                "crm.consents": {"read":read_checks.get("consents"),
                    "business_owner":"original-crm-consents","api":"native-workers-rs",
                    "ui":"REACT_CONNECTED","grant_evidence":"SIGNED_SELF_VERIFIED_EMAIL_ONLY",
                    "operator_suppressions":"ENABLED",
                    "functional_cycle":"EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"},
                "crm.sales": {"read":read_checks.get("sales-deals"),
                    "business_owner":"original-crm-sales", "api":"native-workers-rs",
                    "ui":"REACT_CONNECTED", "account":"ORIGINAL_DOMAIN_D1",
                    "primary_contact":"NOT_CONNECTED",
                    "functional_cycle":"EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"},
                "crm.activities": {"read":read_checks.get("activity-tasks"),
                    "business_owner":"original-crm-activities", "api":"native-workers-rs",
                    "ui":"REACT_CONNECTED","completion":"ORIGINAL_DOMAIN",
                    "functional_cycle":"EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"},
                "crm.party-relationships": {"read":read_checks.get("party-relationships"),
                    "business_owner":"original-crm-party-relationships",
                    "api":"native-workers-rs", "ui":"REACT_CONNECTED",
                    "functional_cycle":"EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"},
                "crm.contact-points": {"read":read_checks.get("contact-points"),
                    "business_owner":"original-crm-contact-points",
                    "api":"native-workers-rs", "ui":"REACT_CONNECTED",
                    "verification":"TRUSTED_EVIDENCE_NOT_CONNECTED",
                    "consent":"SEPARATE_DOMAIN_NOT_CONNECTED",
                    "functional_cycle":"EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"},
                "crm.customer-accounts": {"read":read_checks.get("accounts"),
                    "business_owner":"original-crm-customer-accounts",
                    "api":"native-workers-rs", "ui":"REACT_CONNECTED",
                    "functional_cycle":"EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"},
                "crm.account-overview": {"read": "owner_composition_on_one_d1",
                    "business_owner":"native-worker-read-projection",
                    "ui":"REACT_CONNECTED",
                    "functional_cycle":"EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"}
            },
            "functional_cycle": {
                "browser_buttons": "EXTERNAL_PROTECTED_CI_CHECK_REQUIRED",
                "crud_writes": "EXTERNAL_PROTECTED_CI_CHECK_REQUIRED",
                "d1_request_id": "EXTERNAL_PROTECTED_CI_CHECK_REQUIRED",
                "cloudflare_logs": "EXTERNAL_PROTECTED_CI_CHECK_REQUIRED"
            }
        }),
        if healthy { 200 } else { 503 },
    )
}

// The only handwritten RPC activation and authorization table.
// Paths are exact: a newly generated method is denied until explicitly classified.
// CI compares this table against compiled Buf descriptors, registered Rust traits
// and signed workerd evidence. HTTP POST does not imply write permission.
#[cfg(feature = "native")]
#[derive(Clone, Copy, PartialEq, Eq, serde::Serialize)]
enum RpcPermission {
    Read,
    AdminRead,
    Write,
    SelfWrite,
}

#[cfg(feature = "native")]
#[derive(Clone, Copy, serde::Serialize)]
struct RpcPolicy {
    permission: RpcPermission,
}

#[cfg(feature = "native")]
impl RpcPolicy {
    fn wire_error(
        self,
        error: connectrpc::ConnectError,
        request_id: &str,
        before_dispatch: bool,
    ) -> connectrpc::ConnectError {
        match self.permission {
            RpcPermission::Write | RpcPermission::SelfWrite => {
                diagnostics::wire_write_error(error, request_id, before_dispatch)
            }
            RpcPermission::Read | RpcPermission::AdminRead => error,
        }
    }
}

#[cfg(feature = "native")]
const RPC_POLICIES: &[(&str, RpcPolicy)] = &[
    (
        "/crm.catalog.v2.CatalogService/CreateCatalogConfiguration",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/PublishCatalogConfiguration",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/GetCatalogConfiguration",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/ListCatalogConfigurations",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/ValidateCatalogConfiguration",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/CreateQuote",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/ReviseQuote",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/CloneQuote",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/GetQuote",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/ListQuotes",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/ListQuoteHistory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/CompareQuoteRevisions",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/SubmitQuote",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/ApproveQuote",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/RejectQuote",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/RecordCustomerAcceptance",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/ExpireQuote",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.access.v2.MemberService/GetTeam",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.access.v2.MemberService/ListTeams",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.access.v2.MemberService/CreateTeam",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.access.v2.MemberService/UpdateTeam",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.activities.v2.TaskService/ClaimTask",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.access.v2.MemberService/GetMyMembership",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.access.v2.MemberService/ListMembers",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.access.v2.MemberService/GetMember",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.access.v2.MemberService/ProvisionMember",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.access.v2.MemberService/UpdateMember",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/PutAutomationRule",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/GetAutomationRule",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/ListAutomationRules",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/RunInteractionAutomation",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/CancelAutomationRun",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/GetAutomationRun",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/ListAutomationRuns",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.activities.v2.InteractionService/CreateInteraction",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.activities.v2.InteractionService/GetInteraction",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.activities.v2.InteractionService/ListInteractions",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_360.v2.Customer360Service/GetAccountOverview",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_data_operations.v2.PartyCsvService/PreviewPartyExport",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.customer_data_operations.v2.PartyCsvService/ListPartyImportSources",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.customer_data_operations.v2.PartyCsvService/RegisterPartyImportSource",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.PartyCsvService/PreviewPartyImport",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.customer_data_operations.v2.PartyCsvService/ApplyPartyImport",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsSourceService/CreatePartyImportSourceArtifact",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsSourceService/AppendPartyImportSourceChunk",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsSourceService/FinalizePartyImportSourceArtifact",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsSourceService/CreatePartyImportJobFromSourceArtifact",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsSourceService/ValidatePartyImportSourceBatch",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/CreatePartyImportJob",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/ValidatePartyImportRows",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/FinalizePartyImportValidation",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/StartPartyImportExecution",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/CancelPartyImportJob",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/GetPartyImportJob",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/ListPartyImportJobs",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/ListPartyImportRows",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataExportService/CreatePartyExportJob",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataExportService/StartPartyExportExecution",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataExportService/CancelPartyExportJob",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataExportService/GetPartyExportJob",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataExportService/ListPartyExportJobs",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataExportService/GetPartyExportArtifactChunk",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/PublishProviderProfile",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/PublishMapping",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/GetProviderProfile",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/GetMapping",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/ListProviderProfiles",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/ListMappings",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/CreatePrivacyCase",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/SubmitPrivacyCase",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/VerifyOwnPrivacyCaseSubject",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/CancelPrivacyCase",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/PreviewOwnPrivacyScope",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/GetPrivacyCase",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/ListPrivacyCases",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/CreateSuccessPlan",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/UpdateSuccessPlan",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/GetSuccessPlan",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/GetOnboardingMilestone",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/ListSuccessPlans",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/CreateOnboardingMilestone",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/UpdateOnboardingMilestone",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/ListOnboardingMilestones",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/ListSuccessPlanHistory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/RefreshHealth",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/GetHealthSnapshot",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/ListHealthSnapshots",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/GetRenewalReadiness",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/CreateFollowUpTask",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/ListAccountTasks",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/GetAccountTask",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/UpdateFollowUpTask",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/GetReviewMutation",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/EvaluateRiskPlaybook",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/ListRiskEvaluations",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/SaveStakeholderMap",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/ListStakeholderMaps",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/SaveCustomerReview",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/ListCustomerReviews",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/SaveRiskPlaybook",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/ListRiskPlaybooks",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/CreateQueue",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/UpdateQueue",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/CreateCase",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/AssignCase",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/ChangeCasePriority",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/StartCase",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/ResolveCase",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/ReopenCase",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/AddInternalNote",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/GetQueue",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/ListQueues",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/GetCase",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/ListCases",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/ListCaseEvents",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/GetCaseDepthReceipt",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/SetCaseRelationship",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/ListCaseRelationships",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/ChangeCaseSwarm",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/ListCaseSwarmEvents",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/RecordKnowledgeSuggestion",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/ListKnowledgeSuggestionEvents",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/SaveFeedbackSurvey",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/ListFeedbackSurveys",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/CaptureCaseFeedback",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/ListCaseFeedback",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/RecordKnowledgeOutcome",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/SearchCaseKnowledge",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/GetDeflectionMetrics",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SlaService/SaveBusinessCalendar",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.SlaService/GetBusinessCalendar",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SlaService/ListBusinessCalendars",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SlaService/SaveSlaPolicy",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.SlaService/GetSlaPolicy",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SlaService/ListSlaPolicies",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SlaService/GetCaseSla",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SlaService/ListCaseSlaEvents",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SlaService/AttachCaseSla",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.SlaService/PauseCaseSla",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.SlaService/ResumeCaseSla",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.SlaService/EscalateCase",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.parties.v3.PartyService/CreateParty",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.parties.v3.PartyService/UpdateParty",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.parties.v3.PartyService/GetParty",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.parties.v3.PartyService/ListParties",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.accounts.v2.AccountService/CreateAccount",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.accounts.v2.AccountService/UpdateAccount",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.accounts.v2.AccountService/GetAccount",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.accounts.v2.AccountService/ListAccounts",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contact_points.v2.ContactPointService/CreateContactPoint",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contact_points.v2.ContactPointService/UpdateContactPoint",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contact_points.v2.ContactPointService/VerifyOwnEmailContactPoint",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.contact_points.v2.ContactPointService/GetContactPoint",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contact_points.v2.ContactPointService/ListContactPoints",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.party_relationships.v2.PartyRelationshipService/CreatePartyRelationship",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.party_relationships.v2.PartyRelationshipService/UpdatePartyRelationship",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.party_relationships.v2.PartyRelationshipService/GetPartyRelationship",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.party_relationships.v2.PartyRelationshipService/ListPartyRelationships",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.activities.v2.TaskService/CreateTask",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.activities.v2.TaskService/UpdateTask",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.activities.v2.TaskService/ScheduleReminder",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.activities.v2.TaskService/CompleteTask",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.activities.v2.TaskService/GetTask",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.activities.v2.TaskService/ListTasks",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.activities.v2.TaskService/ListTaskWorkload",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.data_quality.v2.DataQualityService/EvaluatePartyName",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.identity_resolution.v2.IdentityResolutionService/FindSharedEmailCandidates",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.identity_resolution.v2.IdentityResolutionService/CompareParties",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.identity_resolution.v2.IdentityResolutionService/MergeParty",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.identity_resolution.v2.IdentityResolutionService/UnmergeParty",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.identity_resolution.v2.IdentityResolutionService/GetMergeOperation",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.identity_resolution.v2.IdentityResolutionService/ListMergeOperationsByParty",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.identity_resolution.v2.IdentityResolutionService/ResolveCanonicalParty",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.knowledge.v2.KnowledgeService/CreateArticleRevision",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.knowledge.v2.KnowledgeService/UpdateArticleDraft",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.knowledge.v2.KnowledgeService/SubmitArticleReview",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.knowledge.v2.KnowledgeService/RejectArticleReview",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.knowledge.v2.KnowledgeService/PublishArticleRevision",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.knowledge.v2.KnowledgeService/RetireArticleRevision",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.knowledge.v2.KnowledgeService/GetArticleRevision",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.knowledge.v2.KnowledgeService/ListArticleRevisions",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.knowledge.v2.KnowledgeService/SearchArticles",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.consents.v2.ConsentAuthorizationService/EvaluateConsent",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.consents.v2.ConsentAuthorizationService/GetConsentAuthorization",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.consents.v2.ConsentAuthorizationService/SuppressCommunication",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.consents.v2.ConsentAuthorizationService/GrantVerifiedEmailConsent",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.consents.v2.ConsentAuthorizationService/WithdrawConsentAuthorization",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.consents.v2.ConsentAuthorizationService/ListConsentAuthorizations",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/CreateSalesQuota",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/UpdateSalesQuota",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetSalesQuota",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListSalesQuotas",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ExportSalesAnalytics",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetSalesHistory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetSalesScorecard",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetSalesQuotaPerformance",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/PreviewSalesPerformanceReport",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/SaveSalesPerformanceReport",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetSalesPerformanceReport",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListSalesPerformanceReports",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/CreateSalesRoutingRule",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/UpdateSalesRoutingRule",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetSalesRoutingRule",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListSalesRoutingRules",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/PreviewSalesRouting",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/CreateTerritory",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/UpdateTerritory",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetTerritory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListTerritories",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/CreateSalesAccountAssignment",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/UpdateSalesAccountAssignment",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetSalesAccountAssignment",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListSalesAccountAssignments",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/CreateSalesView",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/UpdateSalesView",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetSalesView",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListSalesViews",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/CreatePipeline",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/UpdatePipeline",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetPipeline",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListPipelines",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListStageDeals",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetPipelineMetrics",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetSalesPortfolio",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.LeadService/CreateLead",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.LeadService/GetLead",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.LeadService/ListLeads",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.LeadService/QualifyLead",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.LeadService/RejectLead",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.LeadService/ConvertLead",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.LeadService/ListLeadEvents",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/CreateDeal",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/UpdateDeal",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.sales.v2.DealService/SetOpportunityParticipant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/AdvanceStage",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.sales.v2.DealService/PreviewDealCloseCredit",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/CloseDeal",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.sales.v2.DealService/ReopenDeal",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListDealEvents",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetDeal",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListDeals",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityDefinitionService/PublishPartyRuleSetVersion",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityDefinitionService/GetPartyRuleSetVersion",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityDefinitionService/GetLatestPartyRuleSetVersion",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityDefinitionService/PublishPartyCompletenessProfileVersion",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityDefinitionService/GetPartyCompletenessProfileVersion",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityDefinitionService/GetLatestPartyCompletenessProfileVersion",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityEvaluationService/RequestPartyEvaluation",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityEvaluationService/GetPartyEvaluationJob",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityEvaluationService/GetPartyCompletenessResult",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityFindingService/GetDataQualityFinding",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityFindingService/ListDataQualityFindingsByParty",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityFindingService/ListAssignedDataQualityFindings",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityFindingService/AssignDataQualityFinding",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityFindingService/AcknowledgeDataQualityFinding",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.data_quality.v3.DataQualityFindingService/WaiveDataQualityFinding",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/CreateCatalogItem",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/UpdateCatalogItem",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/PublishCatalogItem",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/GetCatalogItem",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/ListCatalogItems",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/CreatePriceBook",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/CreatePriceBookVersion",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/PublishPriceBook",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/GetPriceBook",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/ListPriceBooks",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/AddPriceEntry",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.catalog.v2.CatalogService/ResolvePrice",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.orders.v2.OrderService/CreateOrder",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.orders.v2.OrderService/GetOrder",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.orders.v2.OrderService/ListOrders",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.orders.v2.OrderService/ChangeOrder",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.orders.v2.OrderService/RequestFulfillment",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.orders.v2.OrderService/RecordFulfillmentOutcome",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.orders.v2.OrderService/RequestCancellation",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.orders.v2.OrderService/RecordCancellationOutcome",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.orders.v2.OrderService/ListOrderHistory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.orders.v2.OrderService/ReconcileOrder",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
];

#[cfg(feature = "native")]
fn rpc_policy(path: &str) -> Option<RpcPolicy> {
    RPC_POLICIES
        .iter()
        .find(|(method, _)| *method == path)
        .map(|(_, rule)| *rule)
}

#[cfg(feature = "native")]
fn compiled_rpc_inventory(env: Env, actor: &access::Actor, request_id: &str) -> (Value, bool) {
    let mut owners = connect_sales::MethodOwners::new();
    let router = connect_sales::router(env, actor, request_id, Some(&mut owners));
    let mut methods: Vec<String> = router
        .methods()
        .map(|path| format!("/{}", path.trim_start_matches('/')))
        .collect();
    methods.sort();
    let mut policy_paths = std::collections::BTreeSet::new();
    let policy_ok = RPC_POLICIES.iter().all(|(path, rule)| {
        policy_paths.insert(*path)
            && router.has_method(path)
            && rpc_policy(path).is_some_and(|found| found.permission == rule.permission)
    }) && methods.iter().all(|path| rpc_policy(path).is_some())
        && !methods.is_empty()
        && owners.len() == methods.len()
        && methods.iter().all(|path| owners.contains_key(path))
        && rpc_policy("/crm.unregistered.v1.Service/Unknown").is_none();
    (
        json!({
            "registered_methods": methods,
            "method_owners": owners,
            "policies": RPC_POLICIES,
            "compiled_policy_check": policy_ok
        }),
        policy_ok,
    )
}

// Classify technical paths once, for both dispatch and safe diagnostics.
// Never emit an arbitrary caller-supplied URL path as an operation label.
#[cfg(feature = "native")]
#[derive(Clone, Copy, PartialEq, Eq)]
enum TechnicalRoute {
    Health,
    Doctor,
    Session,
    Version,
    #[cfg(feature = "native-ci")]
    OriginalDomainCheck,
}

#[cfg(feature = "native")]
impl TechnicalRoute {
    fn from_path(path: &str) -> Option<Self> {
        match path {
            "/api/health" => Some(Self::Health),
            "/api/doctor" => Some(Self::Doctor),
            "/api/session" => Some(Self::Session),
            "/api/version" => Some(Self::Version),
            #[cfg(feature = "native-ci")]
            "/api/_ci/original-domain-check" => Some(Self::OriginalDomainCheck),
            _ => None,
        }
    }
}

#[cfg(feature = "native")]
async fn dispatch(
    req: Request,
    env: Env,
    _tenant: &str,
    request_id: &str,
    actor: &access::Actor,
    technical: Option<TechnicalRoute>,
) -> Result<Response> {
    let path = req.path();
    let method = req.method();
    if path.starts_with("/crm.") {
        if method != Method::Post {
            return rpc_error(connectrpc::ConnectError::unimplemented("POST required"));
        }
        // One explicit policy authorizes every registered RPC.
        let Some(rule) = rpc_policy(&path) else {
            return rpc_error(connectrpc::ConnectError::unimplemented("Unknown RPC"));
        };
        if matches!(
            rule.permission,
            RpcPermission::Write | RpcPermission::AdminRead
        ) && actor.role != "admin"
        {
            return rpc_error(rule.wire_error(
                connectrpc::ConnectError::permission_denied("FORBIDDEN"),
                request_id,
                true,
            ));
        }
        return connect_sales::route(req, env, actor, request_id, rule).await;
    }
    // Explicitly CI-only, signed-Access-gated native workerd proof. This gate
    // performs no D1 writes and makes no claims about module persistence.
    #[cfg(feature = "native-ci")]
    if technical == Some(TechnicalRoute::OriginalDomainCheck) && method == Method::Get {
        let db = env.d1("DB")?;
        let code = original_domain_probe::check();
        let receipt_read = sales_deals::probe_receipt_read(&db, _tenant, request_id).await;
        let checked = code == 0;
        return response(
            json!({
                "result": if checked { "PASS" } else { "FAIL" },
                "code": code,
                "scope": "in-memory original owner domain contracts",
                "owners_executed": ["crm.customer-accounts", "crm.contact-points",
                    "crm.sales", "crm.activities"],
                "original_modules_compiled": 13,
                "d1_owner_persistence": "NOT_TESTED",
                "receipt_read_classification": receipt_read,
                "remaining_owners": "NOT_TESTED"
            }),
            if checked { 200 } else { 503 },
        );
    }
    #[cfg(feature = "native")]
    {
        if technical == Some(TechnicalRoute::Health) && method == Method::Get {
            return response(json!({"service":"crm-dev","status":"ok"}), 200);
        }
        if technical == Some(TechnicalRoute::Session) && method == Method::Get {
            return response(json!({"authenticated":true,"role":actor.role}), 200);
        }
        if technical == Some(TechnicalRoute::Version) && method == Method::Get {
            return response(
                json!({"source":env.var("GIT_SHA")
                .map(|x|x.to_string()).unwrap_or_default(),
                "database":"D1","api":"crm.dev/v1"}),
                200,
            );
        }
    }
    let _ = env;
    error("NOT_FOUND", 404)
}

#[event(fetch)]
pub async fn main(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    #[cfg(feature = "native")]
    {
        // One correlation boundary, shared by Access, native domain and D1.
        // Never trust a caller-supplied request identifier or tenant header.
        let request_id = native_request_id()?;
        let started = Date::now().as_millis();
        let path = req.path();
        let method = req.method();
        // Read version binding before dispatch takes ownership of Env.
        let source_sha = env.var("GIT_SHA").ok().map(|value| value.to_string());
        let technical = TechnicalRoute::from_path(&path);
        let operation = if technical.is_some() || rpc_policy(&path).is_some() {
            path.as_str()
        } else if path.starts_with("/crm.") {
            "unknown_rpc"
        } else {
            "unknown_http"
        };
        let rpc_failure = |error, before_dispatch| {
            let error = match rpc_policy(&path) {
                Some(policy) => policy.wire_error(error, &request_id, before_dispatch),
                None => error,
            };
            rpc_error(error)
        };
        let (result, phase) = match access::actor(&req, &env).await {
            Ok(Some(actor))
                if technical == Some(TechnicalRoute::Doctor) && method == Method::Get =>
            {
                (
                    native_doctor(env, &actor, &request_id).await,
                    diagnostics::Phase::Diagnostics,
                )
            }
            Ok(Some(actor)) => (
                dispatch(req, env, &actor.tenant, &request_id, &actor, technical).await,
                diagnostics::Phase::DomainD1,
            ),
            Ok(None) if path.starts_with("/crm.") => (
                rpc_failure(
                    connectrpc::ConnectError::unauthenticated("AUTH_REQUIRED"),
                    true,
                ),
                diagnostics::Phase::Access,
            ),
            Ok(None) => (error("AUTH_REQUIRED", 401), diagnostics::Phase::Access),
            Err(_) => {
                diagnostics::read_failure(
                    &request_id,
                    diagnostics::Phase::Access,
                    diagnostics::ReadFailureReason::AccessProviderFailed,
                );
                let reply = if path.starts_with("/crm.") {
                    rpc_failure(
                        connectrpc::ConnectError::unavailable("ACCESS_INTERNAL_ERROR"),
                        true,
                    )
                } else {
                    error("ACCESS_INTERNAL_ERROR", 503)
                };
                (reply, diagnostics::Phase::Access)
            }
        };
        let mut reply = match result {
            Ok(reply) => reply,
            Err(error_source) => {
                if matches!(
                    rpc_policy(&path).map(|policy| policy.permission),
                    Some(RpcPermission::Read | RpcPermission::AdminRead)
                ) {
                    diagnostics::read_failure(
                        &request_id,
                        phase,
                        diagnostics::ReadFailureReason::dispatch(&error_source),
                    );
                }
                if path.starts_with("/crm.") {
                    rpc_failure(connectrpc::ConnectError::internal("INTERNAL_ERROR"), false)?
                } else {
                    error("INTERNAL_ERROR", 500)?
                }
            }
        };
        reply.headers_mut().set("x-request-id", &request_id)?;
        reply
            .headers_mut()
            .set("x-crm-runtime", "native-workers-rs")?;
        if let Some(value) = source_sha
            && value.len() == 40
            && value.bytes().all(|byte| byte.is_ascii_hexdigit())
        {
            reply.headers_mut().set("x-crm-source-sha", &value)?;
        }
        let elapsed = Date::now().as_millis().saturating_sub(started);
        let error_code = reply.headers().get("x-crm-error-code").ok().flatten();
        diagnostics::request(
            &request_id,
            operation,
            phase,
            reply.status_code(),
            error_code.as_deref(),
            elapsed,
        );
        Ok(reply)
    }

    #[cfg(not(feature = "native"))]
    {
        let _ = (req, env);
        error("AUTH_REQUIRED", 403)
    }
}

// One native workers-rs entrypoint accepts future Cron Triggers; no cron is
// configured until rule/run/receipt execution has passed both acceptance gates.
// Do not read cross-tenant business events without an authorized tenant/claim.
// This metadata-only compatibility probe cannot create tasks or impersonate Access.
#[event(scheduled)]
pub async fn scheduled(event: ScheduledEvent, env: Env, ctx: ScheduleContext) {
    activity_scheduled::scheduled(event, env, ctx).await;
}
