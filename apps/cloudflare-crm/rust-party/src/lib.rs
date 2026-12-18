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
mod access_workspace;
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
mod cadence_enrollments;
#[cfg(feature = "native")]
mod catalog;
#[cfg(feature = "native")]
mod communication_preferences;
#[cfg(feature = "native")]
mod connect_sales;
#[cfg(feature = "native")]
mod consents;
#[cfg(feature = "native")]
mod contact_points;
#[cfg(feature = "native")]
mod contract_subscriptions;
mod contracts;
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
mod documents;
#[cfg(feature = "native")]
mod email_inbox;
#[cfg(feature = "native")]
mod external_calendar;
#[cfg(feature = "native")]
mod identity_resolution;
#[cfg(feature = "native")]
mod knowledge;
#[cfg(feature = "native")]
mod marketing_campaigns;
#[cfg(feature = "native")]
mod marketing_segments;
#[cfg(feature = "native")]
mod message_composition;
#[cfg(feature = "native")]
mod name_search;
#[cfg(feature = "native")]
mod orders;
#[cfg(feature = "native-ci")]
mod original_domain_probe;
#[cfg(feature = "native")]
mod party_relationships;
#[cfg(feature = "native")]
mod phone_channels;
#[cfg(feature = "native")]
mod projects;
#[cfg(feature = "native")]
mod purpose_contact;
#[cfg(feature = "native")]
mod sales_activities_link;
#[cfg(feature = "native")]
mod sales_cadences;
#[cfg(feature = "native")]
mod sales_contract;
#[cfg(feature = "native")]
mod sales_deals;
#[cfg(feature = "native")]
mod sales_forecast;
#[cfg(feature = "native")]
mod sales_leads;
mod sales_performance;
#[cfg(feature = "native")]
mod sales_pipelines;
#[cfg(feature = "native")]
mod sales_quotes;
mod sales_report_delivery;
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
mod support_feedback;
#[cfg(feature = "native")]
mod support_reporting;
#[cfg(feature = "native")]
mod support_routing;
#[cfg(feature = "native")]
mod support_sla;
#[cfg(feature = "native")]
pub mod telegram_accounts;
#[cfg(feature = "native")]
mod telegram_inbox;
#[cfg(feature = "native")]
pub mod telegram_messages;
mod telegram_privacy;
#[cfg(feature = "native")]
pub mod telegram_runtime;
#[path = "../../telegram-runtime/contract.rs"]
pub mod telegram_runtime_contract;
#[cfg(feature = "native")]
mod web_chat;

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
#[derive(Deserialize)]
struct SchemaTable {
    name: String,
}

#[cfg(feature = "native")]
#[derive(Deserialize)]
struct TenantColumn {
    table_name: String,
    tenant_column: String,
}

#[cfg(feature = "native")]
#[derive(Deserialize)]
struct TenantProbe {
    table_name: String,
    tenant_visible: i64,
}

#[cfg(feature = "native")]
async fn native_doctor(env: Env, actor: &access::Actor, request_id: &str) -> Result<Response> {
    let tenant = &actor.tenant;
    // The existing release gate derives the expected table set from canonical migrations.
    // Full DDL parity (columns, indexes, views, triggers) remains a protected release check.
    let db = env.d1("DB")?;
    let table_inventory = bind(
        &db,
        "SELECT name FROM sqlite_master WHERE type='table' AND substr(name,1,4)='crm_' ORDER BY name",
        &[],
    )?
    .all()
    .await?;
    let table_names: Vec<String> = table_inventory
        .results::<SchemaTable>()?
        .into_iter()
        .map(|table| table.name)
        .collect();

    // Discover tenant keys from SQLite's live schema instead of maintaining
    // a module/table allowlist. crm_tenants is the only globally keyed table;
    // any future global CRM table must be explicitly classified before it can pass.
    let tenant_column_inventory = bind(
        &db,
        "SELECT m.name AS table_name, CASE MAX(CASE p.name WHEN 'tenant' THEN 2 WHEN 'tenant_id' THEN 1 ELSE 0 END) WHEN 2 THEN 'tenant' ELSE 'tenant_id' END AS tenant_column FROM sqlite_master AS m, pragma_table_info(m.name) AS p WHERE m.type='table' AND substr(m.name,1,4)='crm_' AND p.name IN ('tenant','tenant_id') GROUP BY m.name ORDER BY m.name",
        &[],
    )?
    .all()
    .await?;
    let mut tenant_columns = tenant_column_inventory.results::<TenantColumn>()?;
    // The tenant root is keyed by id, not by tenant/tenant_id.
    tenant_columns.retain(|column| column.table_name != "crm_tenants");

    let has_tenant_root = table_names.iter().any(|name| name == "crm_tenants");
    let tenant_scoped_names: std::collections::BTreeSet<String> = tenant_columns
        .iter()
        .map(|column| column.table_name.clone())
        .collect();
    let unclassified_tables: Vec<String> = table_names
        .iter()
        .filter(|name| name.as_str() != "crm_tenants" && !tenant_scoped_names.contains(*name))
        .cloned()
        .collect();

    let mut probes: Vec<(String, String)> = tenant_columns
        .iter()
        .map(|column| (column.table_name.clone(), column.tenant_column.clone()))
        .collect();
    if has_tenant_root {
        probes.push(("crm_tenants".into(), "id".into()));
    }
    let probe_sql_valid = probes
        .iter()
        .all(|probe| diagnostics::tenant_probe_sql(std::slice::from_ref(probe)).is_some());
    let expected_table_digest = env
        .var("CRM_SCHEMA_TABLES_SHA256")
        .ok()
        .map(|value| value.to_string());
    let table_set_ok =
        diagnostics::table_set_matches(&table_names, expected_table_digest.as_deref());
    let schema_ok = !table_names.is_empty()
        && table_set_ok
        && has_tenant_root
        && unclassified_tables.is_empty()
        && probes.len() == table_names.len()
        && probe_sql_valid;

    // Execute one tenant-bound statement per table in one D1 batch. This avoids
    // compound SELECT limits and counts as one D1 request for the Worker invocation.
    // Every statement is read-only and parameterized by the Access-verified tenant.
    let mut statements = Vec::with_capacity(probes.len());
    let mut tenant_probe_ok = probe_sql_valid && !probes.is_empty();
    if tenant_probe_ok {
        for (table, column) in &probes {
            let single_probe = [(table.clone(), column.clone())];
            let Some(sql) = diagnostics::tenant_probe_sql(&single_probe) else {
                tenant_probe_ok = false;
                break;
            };
            let bindings = [JsValue::from_str(tenant)];
            match bind(&db, &sql, &bindings) {
                Ok(statement) => statements.push(statement),
                Err(_) => {
                    tenant_probe_ok = false;
                    break;
                }
            }
        }
    }

    let mut probe_rows: Vec<TenantProbe> = Vec::new();
    if tenant_probe_ok {
        match db.batch(statements).await {
            Ok(results) if results.len() == probes.len() => {
                for (result, (expected_table, _)) in results.into_iter().zip(probes.iter()) {
                    let mut rows = match result.results::<TenantProbe>() {
                        Ok(rows) => rows,
                        Err(_) => {
                            tenant_probe_ok = false;
                            break;
                        }
                    };
                    if rows.len() != 1 || rows[0].table_name.as_str() != expected_table.as_str() {
                        tenant_probe_ok = false;
                        break;
                    }
                    probe_rows.push(rows.remove(0));
                }
            }
            _ => tenant_probe_ok = false,
        }
    }

    let expected_probe_names: std::collections::BTreeSet<String> =
        probes.iter().map(|(table, _)| table.clone()).collect();
    let observed_probe_names: std::collections::BTreeSet<String> = probe_rows
        .iter()
        .map(|probe| probe.table_name.clone())
        .collect();
    tenant_probe_ok = tenant_probe_ok
        && probe_rows.len() == probes.len()
        && observed_probe_names == expected_probe_names;
    let tenant_root_present = probe_rows
        .iter()
        .find(|probe| probe.table_name == "crm_tenants")
        .is_some_and(|probe| probe.tenant_visible == 1);
    let reads_ok = schema_ok && tenant_probe_ok && tenant_root_present;

    // Check the audit column itself, not the current number of audit records.
    let audit_request_id = bind(
        &db,
        "SELECT COUNT(*) AS present FROM pragma_table_info('crm_audit') WHERE name='request_id'",
        &[],
    )?
    .first::<SchemaCount>(None)
    .await?;
    let trace_ready = audit_request_id.is_some_and(|value| value.present == 1);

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

    // Inspect the actual registered Connect handlers, not a parallel route list.
    // Detailed paths/policies stay Admin-only; the aggregate owner inventory is safe
    // to show to Viewer and is explicitly limited to registered RPC owners.
    let (rpc, policy_ok) = compiled_rpc_inventory(env, actor, request_id);
    let module_inventory = rpc.get("module_inventory").cloned().unwrap_or(Value::Null);
    let healthy = schema_ok && reads_ok && trace_ready && identity_ok && policy_ok;
    response(
        json!({
            "application": "crm-dev",
            "runtime": "workers-rs",
            "entrypoint": "native-workers-rs",
            "rpc": if actor.role == "admin" {rpc} else {Value::Null},
            "source": source.unwrap_or_else(|| "NOT_AVAILABLE".into()),
            "worker_version": worker_version.unwrap_or_else(|| "NOT_AVAILABLE".into()),
            "release": {
                "source_version": if identity_ok {"PASS"} else {"FAIL"},
                "traffic_percentage": "EXTERNAL_CLOUDFLARE_DEPLOYMENTS_CHECK_REQUIRED",
                "native_only": true
            },
            "access": {
                "status": "PASS",
                "check": "signed JWT and enrolled tenant",
                "principal_scope": "verified_access_tenant"
            },
            "database": {
                "status": if schema_ok && reads_ok && trace_ready {"PASS"} else {"FAIL"},
                "tables": {
                    "status": if schema_ok {"PASS"} else {"FAIL"},
                    "inventory_source": "sqlite_master",
                    "inventory_scope": "all_live_crm_tables",
                    "source_parity": "EXTERNAL_PROTECTED_CI_CHECK_REQUIRED",
                    "table_set_parity": if table_set_ok {"PASS"} else {"FAIL"},
                    "observed": table_names.len(),
                    "tenant_scoped": tenant_columns.len(),
                    "global_tenant_root": if has_tenant_root {"PASS"} else {"FAIL"},
                    "unclassified_count": unclassified_tables.len(),
                    "unclassified": if actor.role == "admin" {json!(unclassified_tables)} else {json!([])},
                    "names": if actor.role == "admin" {json!(table_names)} else {Value::Null}
                },
                "tenant_reads": {
                    "status": if reads_ok {"PASS"} else {"FAIL"},
                    "scope": "verified_access_tenant",
                    "probe_kind": "tenant_bound_exists",
                    "checked_tables": probe_rows.len(),
                    "expected_tables": probes.len(),
                    "tenant_root": if tenant_root_present {"PASS"} else {"FAIL"},
                    "unclassified_count": unclassified_tables.len()
                },
                "audit": {
                    "request_id_column": if trace_ready {"PASS"} else {"FAIL"}
                }
            },
            "modules": module_inventory,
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
        "/crm.documents.v2.DocumentService/RequestDocumentDelivery",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/ChangeDocumentDelivery",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/GetDocumentDelivery",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/ListDocumentDeliveries",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/GetBuyerDocument",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/SetDocumentArtifactPolicy",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/GetDocumentArtifactPolicy",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/CreateProject",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/ChangeProject",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/GetProject",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/ListProjects",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/ListProjectHistory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/GetProjectPortfolio",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/PublishWorkTemplate",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/GetWorkTemplate",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/ListWorkTemplates",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/ChangeProjectGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/GetProjectGrant",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/ListProjectGrants",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.projects.v2.ProjectService/GetCustomerProject",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/SaveResourceProfile",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/GetResourceProfile",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/ListResourceProfiles",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/ReserveAppointment",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/ChangeAppointment",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/GetAppointment",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/ListAppointments",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/ListAppointmentHistory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/CreateWorkOrder",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/PerformWorkOrder",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/GetWorkOrder",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/ListWorkOrders",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.projects.v2.FieldWorkService/ListWorkOrderHistory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.CommunicationPreferencesService/SaveContactPreferences",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.CommunicationPreferencesService/GetContactPreferences",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.CommunicationPreferencesService/GetPreferenceReceipt",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.PurposeContactService/AcknowledgePurposeContactNotification",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.PurposeContactService/QueuePurposeContact",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PurposeContactService/CancelPurposeContact",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PurposeContactService/GetPurposeContact",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.PurposeContactService/ListPurposeContacts",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.MessageCompositionService/SaveMessageTemplate",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.MessageCompositionService/GetMessageTemplateVersion",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.MessageCompositionService/ListMessageTemplates",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.MessageCompositionService/SetMySignature",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.MessageCompositionService/GetMySignature",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.MessageCompositionService/GetCompositionReceipt",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/AuthorizeCallMedia",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/RevokeCallMedia",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/ObserveCallMedia",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/ListCallMedia",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/SetPhoneCaseLink",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/MarkPhoneThreadRead",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/ListPhoneTimeline",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/SetSmsReplyGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/ListSmsReplyGrants",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/LinkPhoneParticipant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/AssignPhoneThread",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/QueueSmsReply",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/TransitionSmsReply",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/ListSmsReplies",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/RegisterPhoneSource",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/SetPhoneSourceEnabled",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/ListPhoneSources",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/ObservePhoneEvent",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/GetPhoneThread",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/ListPhoneThreads",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/ListPhoneRecords",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/ListPhoneEventEvidence",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.PhoneChannelsService/GetPhoneMutationReceipt",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/SetWebChatCaseLink",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/SetWebChatReplyGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/ListWebChatReplyGrants",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/QueueWebChatReply",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/TransitionWebChatReply",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/ListWebChatReplies",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/LinkWebChatParticipant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/RegisterWebChatSource",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/SetWebChatSourceEnabled",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/ListWebChatSources",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/ObserveWebChatEvent",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/GetWebChatThread",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/ListWebChatThreads",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/ListWebChatTimeline",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/AssignWebChatThread",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/MarkWebChatThreadRead",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.WebChatService/GetWebChatMutationReceipt",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/QueueExternalCalendarChange",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/TransitionExternalCalendarChange",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/ListExternalCalendarChanges",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/SetExternalCalendarActivityLink",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/GetExternalCalendarActivityLink",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/RegisterExternalCalendarSource",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/SetExternalCalendarSourceEnabled",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/ListExternalCalendarSources",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/ObserveExternalCalendarEvent",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/ListExternalCalendarEvents",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/GetExternalCalendarEvent",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/ListExternalCalendarObservations",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.ExternalCalendarService/GetExternalCalendarMutationReceipt",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/PublishDocumentTemplate",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/GetDocumentTemplate",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/ListDocumentTemplates",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/CreateDocument",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/EditDocumentDraft",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/IssueDocument",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/VoidDocument",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/CancelDocumentDraft",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/GetDocument",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/ListDocuments",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/ListDocumentHistory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.documents.v2.DocumentService/DownloadDocument",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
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
        "/crm.sales.v2.QuoteService/IssueQuoteGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/RevokeQuoteGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/GetQuoteGrant",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/ListQuoteGrants",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/CheckQuoteGrant",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/DecideBuyerQuote",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.sales.v2.QuoteService/GetBuyerQuote",
        RpcPolicy {
            permission: RpcPermission::Read,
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
        "/crm.access.v2.MemberService/ListCompiledOperations",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.access.v2.MemberService/ListAdministrativeAudit",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.access.v2.MemberService/GetWorkspaceSettings",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.access.v2.MemberService/ListWorkspaceSettings",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.access.v2.MemberService/PreviewWorkspaceSettings",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.access.v2.MemberService/PublishWorkspaceSettings",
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
        "/crm.activities.v2.AutomationService/SaveAutomationDraft",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/GetAutomationDraft",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/ListAutomationDrafts",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/PublishAutomationDraft",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/PreviewAutomationDraft",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/SimulateAutomationRule",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.activities.v2.AutomationService/DecideAutomationApproval",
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
        "/crm.activities.v2.AutomationService/RecoverAutomationAction",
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
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/GetSyncMutationReceipt",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/GetInboundSyncCheckpoint",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/ChangeSyncContract",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/CommitInboundSyncCheckpoint",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/ListOutboundSyncRecords",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/PublishOutboundSyncRecord",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_data_operations.v2.CustomerDataOperationsService/AcknowledgeOutboundSyncRecord",
        RpcPolicy {
            permission: RpcPermission::Write,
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
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/ExecuteEnrichment",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/ApplyEnrichmentSuggestion",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/ReviewEnrichmentSuggestion",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/CreateOwnEnrichment",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/CreateEnrichmentDraft",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/CancelEnrichmentDraft",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/ExpireEnrichmentDraft",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/GetEnrichmentDraft",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/ListEnrichmentDrafts",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_enrichment.v2.EnrichmentConfigurationService/PreviewEnrichment",
        RpcPolicy {
            permission: RpcPermission::Read,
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
        "/crm.customer_privacy.v2.PrivacyCaseService/PlaceCommunicationRestriction",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/ReleaseCommunicationRestriction",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/GetCommunicationRestriction",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/ListCommunicationRestrictions",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/PlaceLegalHold",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/ReleaseLegalHold",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/GetLegalHold",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/ListLegalHolds",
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
        "/crm.customer_privacy.v2.PrivacyCaseService/CaptureOwnPrivacyScope",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/SubmitOwnPrivacyPlanForApproval",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/GetPrivacyPlan",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/SavePrivacyExport",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/ApprovePrivacyPlan",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/EraseApprovedContactPoint",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/EraseApprovedPrivacyExport",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/FinishPrivacyCase",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_privacy.v2.PrivacyCaseService/GetOwnPrivacyScopeCapture",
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
        "/crm.customer_success.v2.CustomerSuccessService/GetRetentionPortfolio",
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
        "/crm.customer_success.v2.CustomerSuccessService/CreateRenewalCoordination",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/UpdateRenewalCoordination",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/GetRenewalCoordination",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/ListRenewalCoordinations",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/ListRenewalCoordinationHistory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.customer_success.v2.CustomerSuccessService/GetRenewalMutation",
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
        "/crm.support.v2.CaseService/CorrectCaseCommercialScope",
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
        "/crm.support.v2.CaseService/RecordCaseServiceException",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/ListCaseServiceExceptions",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/SaveCaseReplyTemplate",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/ListCaseReplyTemplates",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/AddCasePublicReply",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/ListCasePublicReplies",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/ListPortalSurveys",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/SubmitPortalFeedback",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.support.v2.CaseService/RecordPortalKnowledgeOutcome",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.support.v2.CaseService/ListCaseCustomerOutcomes",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/ListPortalCases",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/SubmitPortalCase",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.support.v2.CaseService/IssueCasePortalGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/RevokeCasePortalGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseService/ListCasePortalGrants",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.support.v2.CaseService/GetPortalCase",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/ReplyPortalCase",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.support.v2.CaseService/SearchPortalKnowledge",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.CaseService/GetServiceReport",
        RpcPolicy {
            permission: RpcPermission::Read,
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
        "/crm.support.v2.CaseDepthService/RecordCaseFeedbackEvidence",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.CaseDepthService/ListCaseFeedbackEvidence",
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
        "/crm.support.v2.SupportRoutingService/SaveSupportSkill",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.SupportRoutingService/ListSupportSkills",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SupportRoutingService/SetMemberRoutingProfile",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.SupportRoutingService/ListMemberRoutingProfiles",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SupportRoutingService/SaveQueueRoutingPolicy",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.SupportRoutingService/GetQueueRoutingPolicy",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SupportRoutingService/GetQueueWorkload",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SupportRoutingService/PreviewCaseRouting",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SupportRoutingService/DispatchCaseRouting",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.support.v2.SupportRoutingService/ListCaseRoutingHistory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.support.v2.SupportRoutingService/GetRoutingReceipt",
        RpcPolicy {
            permission: RpcPermission::Read,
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
        "/crm.identity_resolution.v2.IdentityResolutionService/ReviewDuplicateCandidate",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.identity_resolution.v2.IdentityResolutionService/GetDuplicateCandidateCase",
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
        "/crm.consents.v2.ConsentAuthorizationService/GrantVerifiedMessagingConsent",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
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
        "/crm.sales.v2.DealService/SubmitSalesForecast",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/DecideSalesForecast",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetSalesForecast",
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
        "/crm.sales.v2.DealService/RevokeSalesReportRecipient",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/ScheduleSalesReportDelivery",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListSalesReportDeliveries",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/SaveBusinessReportDefinition",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetBusinessReportDefinition",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListBusinessReportDefinitions",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetBusinessReport",
        RpcPolicy {
            permission: RpcPermission::Read,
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
        "/crm.sales.v2.LeadService/PreviewLeadAssessment",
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
        "/crm.sales.v2.MarketingCampaignService/RecordCampaignCost",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/GetCampaignCost",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/ListCampaignCosts",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/GetCampaignHierarchyTotals",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/RecordCampaignEvent",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/GetCampaignEvent",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/GetCampaignCohortSummary",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/GetCampaignDealAttribution",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/RecordCampaignAdObservation",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/ListCampaignAdObservations",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/ListCampaignLineage",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/PublishMarketingCampaign",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/GetMarketingCampaign",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.MarketingCampaignService/ListMarketingCampaigns",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.MarketingSegmentService/CaptureMarketingSegment",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.MarketingSegmentService/GetMarketingSegment",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.MarketingSegmentService/ListMarketingSegments",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.CadenceEnrollmentService/EnrollCadence",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.CadenceEnrollmentService/ChangeCadenceEnrollment",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.CadenceEnrollmentService/GetCadenceEnrollment",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.CadenceEnrollmentService/ListCadenceEnrollments",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.SalesCadenceService/PublishCadenceVersion",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.SalesCadenceService/GetCadenceVersion",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.SalesCadenceService/ListCadenceVersions",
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
        "/crm.sales.v2.DealService/AwardReferralCredit",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetReferralCredit",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/SetPartnerProgram",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetPartnerProgram",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/IssueDealPartnerGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/RevokeDealPartnerGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetDealPartnerGrant",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListDealPartnerGrants",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/RegisterDealPartner",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.sales.v2.DealService/DecideDealPartner",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetDealPartner",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetPartnerPortal",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/GetPartnerPerformance",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.sales.v2.DealService/ListDealPartners",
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
        "/crm.contracts.v2.SubscriptionService/PublishSubscriptionPlan",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.SubscriptionService/GetSubscriptionPlan",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contracts.v2.SubscriptionService/ListSubscriptionPlans",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contracts.v2.SubscriptionService/CreateSubscription",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.SubscriptionService/TransitionSubscription",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.SubscriptionService/ChangeSubscriptionPlan",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.SubscriptionService/RenewSubscriptionPeriod",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.SubscriptionService/RecordSubscriptionUsage",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.SubscriptionService/GetSubscription",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contracts.v2.SubscriptionService/ListSubscriptions",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contracts.v2.SubscriptionService/ListSubscriptionHistory",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contracts.v2.SubscriptionService/CheckEntitlement",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/ExtendServiceInstanceWarranty",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/RegisterServiceInstance",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/RecordServiceInstanceEvidence",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/GetServiceInstance",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/ListServiceInstances",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/CreateContract",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/ExecuteContract",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/AmendContract",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/TerminateContract",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/GetContract",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/ListContracts",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.contracts.v2.ContractService/ListContractHistory",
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
        "/crm.orders.v2.OrderService/ExportOrderEconomics",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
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
        "/crm.orders.v2.OrderService/RequestOrderReturnIntent",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.orders.v2.OrderService/CancelOrderReturnIntent",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.orders.v2.OrderService/GetOrderReturnIntent",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.orders.v2.OrderService/ListOrderReturnIntents",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.orders.v2.OrderService/RequestOrderFinancialReconciliation",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.orders.v2.OrderService/RecordOrderFinancialObservation",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.orders.v2.OrderService/GetOrderFinancialReconciliation",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.orders.v2.OrderService/ListOrderFinancialReconciliations",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.orders.v2.OrderService/GetOrderSettlement",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.orders.v2.OrderService/ApplyOrderSettlement",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.orders.v2.OrderService/ReconcileOrder",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/CreateTelegramAccount",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/ConfigureAccountIntake",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/StartOwnerConnection",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/PollOwnerConnection",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/CompleteAccountPassword",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/ConfirmAccountConnection",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/GetAccountConnectionStatus",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/SetAccountGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/RevokeAccountGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/DisconnectAccount",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/GetAccountMutationReceipt",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/ListAccountGrants",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.communications.v2.TelegramAccountService/ListAccessibleAccounts",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/UpdateEmailDraft",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/DiscardEmailDraft",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/CreateEmailDraft",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/GetEmailDraft",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/ListEmailThreads",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/ListEmailObservations",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/IngestEmailObservation",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/MarkEmailObservationRead",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/GetEmailObservation",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/ListEmailDrafts",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/CreateEmailAccount",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/ConfigureEmailIntake",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/CreateEmailGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/RevokeEmailGrant",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/ListEmailAccounts",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/ListEmailGrants",
        RpcPolicy {
            permission: RpcPermission::AdminRead,
        },
    ),
    (
        "/crm.communications.v2.EmailInboxService/GetEmailMutationReceipt",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.TelegramInboxService/AssignConversation",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.TelegramInboxService/LinkConversationToParty",
        RpcPolicy {
            permission: RpcPermission::Write,
        },
    ),
    (
        "/crm.communications.v2.TelegramInboxService/MarkConversationRead",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.TelegramInboxService/GetConversationMutationReceipt",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.TelegramInboxService/GetReplyReceipt",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.TelegramInboxService/RecheckReplyOutcome",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.TelegramInboxService/QueueReply",
        RpcPolicy {
            permission: RpcPermission::SelfWrite,
        },
    ),
    (
        "/crm.communications.v2.TelegramInboxService/ListChannelInbox",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.TelegramInboxService/ListConversations",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.TelegramInboxService/GetConversation",
        RpcPolicy {
            permission: RpcPermission::Read,
        },
    ),
    (
        "/crm.communications.v2.TelegramInboxService/ListMessages",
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
    let owner_counts = diagnostics::module_owner_counts(&owners);
    let registered_rpc_methods = methods.len();
    let registered_owner_count = owner_counts.len();
    (
        json!({
            "registered_methods": methods,
            "method_owners": owners,
            "policies": RPC_POLICIES,
            "module_inventory": {
                "source": "compiled_connect_router.method_owners",
                "scope": "registered_rpc_owners_only",
                "registered_owner_count": registered_owner_count,
                "registered_rpc_methods": registered_rpc_methods,
                "registered_methods_by_owner": owner_counts
            },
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
        if (actor.role == "buyer"
            && !matches!(
                path.as_str(),
                "/crm.sales.v2.QuoteService/GetBuyerQuote"
                    | "/crm.sales.v2.QuoteService/DecideBuyerQuote"
                    | "/crm.documents.v2.DocumentService/GetBuyerDocument"
            ))
            || (actor.role == "partner"
                && !matches!(
                    path.as_str(),
                    "/crm.sales.v2.DealService/GetPartnerPortal"
                        | "/crm.sales.v2.DealService/RegisterDealPartner"
                ))
            || (matches!(
                rule.permission,
                RpcPermission::Write | RpcPermission::AdminRead
            ) && actor.role != "admin"
                && !(actor.role == "partner"
                    && path.as_str() == "/crm.sales.v2.DealService/RegisterDealPartner"))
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

// This deployment binding is outside the rollback-able D1. Only the exact
// active value admits new work; it does not certify drain of older invocations.
#[cfg(feature = "native")]
fn execution_enabled(env: &Env) -> bool {
    env.var("CRM_EXECUTION_MODE")
        .is_ok_and(|value| value.to_string() == "active")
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
        let enabled = execution_enabled(&env);
        let actor = if enabled {
            access::actor(&req, &env).await
        } else {
            Ok(None)
        };
        let (result, phase) = match actor {
            _ if !enabled => (
                if path.starts_with("/crm.") {
                    rpc_failure(
                        connectrpc::ConnectError::unavailable("CRM_EXECUTION_PAUSED"),
                        true,
                    )
                } else {
                    error("CRM_EXECUTION_PAUSED", 503)
                },
                diagnostics::Phase::Access,
            ),
            Ok(Some(actor))
                if technical == Some(TechnicalRoute::Doctor) && method == Method::Get =>
            {
                (
                    native_doctor(env, &actor, &request_id).await,
                    diagnostics::Phase::Diagnostics,
                )
            }
            Ok(Some(actor)) => {
                let enqueue = path == "/crm.communications.v2.TelegramInboxService/QueueReply"
                    && method == Method::Post;
                let dispatch_env = enqueue.then(|| env.clone());
                let result =
                    dispatch(req, env, &actor.tenant, &request_id, &actor, technical).await;
                if let Some(dispatch_env) = dispatch_env {
                    let tenant = actor.tenant.clone();
                    let identity = actor.identity.clone();
                    let committed_request = request_id.clone();
                    // Register work on the account DO after the durable D1
                    // receipt. Only the alarm invokes the provider; Cron
                    // recovers any notification lost after commitment.
                    _ctx.wait_until(async move {
                        if let Err(error) = telegram_messages::wake_after_enqueue(
                            &dispatch_env,
                            &tenant,
                            &identity,
                            &committed_request,
                        )
                        .await
                        {
                            console_error!("CRM_TELEGRAM_OUTBOX_WAKE_FAILED: {:?}", error);
                        }
                    });
                }
                (result, diagnostics::Phase::DomainD1)
            }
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

/// Private WorkerEntrypoint method, never a public Connect or HTTP route.
#[cfg(feature = "native")]
#[wasm_bindgen::prelude::wasm_bindgen]
pub async fn telegram_sync_wake(
    env: Env,
    name: String,
    generation: String,
) -> std::result::Result<f64, JsValue> {
    if !execution_enabled(&env) {
        return Err(JsValue::from_str("CRM_EXECUTION_PAUSED"));
    }
    telegram_messages::dispatch_runtime_wake(&env, &name, &generation)
        .await
        .map_err(|error| JsValue::from_str(&format!("{error:?}")))
}

// One native workers-rs entrypoint accepts future Cron Triggers; no cron is
// configured until rule/run/receipt execution has passed both acceptance gates.
// Do not read cross-tenant business events without an authorized tenant/claim.
// This metadata-only compatibility probe cannot create tasks or impersonate Access.
#[event(scheduled)]
pub async fn scheduled(event: ScheduledEvent, env: Env, ctx: ScheduleContext) {
    #[cfg(feature = "native")]
    if !execution_enabled(&env) {
        console_log!("CRM_EXECUTION_PAUSED");
        return;
    }
    #[cfg(feature = "native")]
    let scheduled_at = event.schedule();
    activity_scheduled::scheduled(event, &env, ctx).await;
    #[cfg(feature = "native")]
    if scheduled_at.is_finite()
        && scheduled_at > 0.0
        && let Some(nanos) = (scheduled_at as i64).checked_mul(1_000_000)
        && let Ok(db) = env.d1("DB")
        && sales_report_delivery::dispatch(&db, nanos.max(now_nanos()))
            .await
            .is_err()
    {
        console_error!("CRM_SALES_REPORT_DELIVERY_DISPATCH_UNCONFIRMED");
    }
    #[cfg(feature = "native")]
    if scheduled_at.is_finite()
        && scheduled_at > 0.0
        && let Some(nanos) = (scheduled_at as i64).checked_mul(1_000_000)
        && let Err(error) = telegram_messages::dispatch_scheduled(&env, nanos).await
    {
        console_error!("CRM_TELEGRAM_SCHEDULED_FAILED: {:?}", error);
    }
}
