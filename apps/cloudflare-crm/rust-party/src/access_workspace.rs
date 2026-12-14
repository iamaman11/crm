//! Governed workspace presentation in the original Access tenant boundary.
//! No settings value can grant or revoke permissions.
use super::access_members::MemberContext;
use super::d1_write::{self, Confirmation, OwnerFailure};
use super::diagnostics::{MutationFailure, ReceiptUncertainty};
use super::{access_members, bind};
use connectrpc::ErrorCode;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Result};

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum AccountFieldKind {
    Text,
    Integer,
    Boolean,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct AccountField {
    pub key: String,
    pub label: String,
    pub kind: AccountFieldKind,
    pub required: bool,
    pub text_max_length: Option<i32>,
    pub integer_min: Option<i32>,
    pub integer_max: Option<i32>,
}

fn decode_list<'de, D, T>(deserializer: D) -> std::result::Result<Vec<T>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::de::DeserializeOwned,
{
    let encoded = String::deserialize(deserializer)?;
    serde_json::from_str(&encoded).map_err(serde::de::Error::custom)
}

fn valid_key(key: &str) -> bool {
    key.len() <= 48
        && key.as_bytes().first().is_some_and(u8::is_ascii_lowercase)
        && key
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_')
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum AccountListStatus {
    All,
    Active,
    Inactive,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct AccountListView {
    pub key: String,
    pub name: String,
    pub search: String,
    pub status: AccountListStatus,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum AccountSectionKind {
    Relations,
    Work,
    Commercial,
    Timeline,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct AccountSection {
    pub kind: AccountSectionKind,
    pub collapse_when_empty: bool,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub(super) enum AccountFormFieldKind {
    Name,
    PrimaryParty,
    Status,
}

#[derive(Clone, Debug, Deserialize, Serialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct AccountFormField {
    pub kind: AccountFormFieldKind,
    pub guidance: String,
}

fn validate_account_form(fields: &[AccountFormField]) -> std::result::Result<(), &'static str> {
    if fields.is_empty() {
        return Ok(());
    }
    if fields.len() != 3 {
        return Err("ACCESS_ACCOUNT_FORM_INVALID");
    }
    for (i, field) in fields.iter().enumerate() {
        if fields[..i].iter().any(|other| other.kind == field.kind)
            || field.guidance.trim() != field.guidance
            || field.guidance.chars().count() > 200
            || field.guidance.chars().any(char::is_control)
        {
            return Err("ACCESS_ACCOUNT_FORM_INVALID");
        }
    }
    Ok(())
}

fn validate_account_sections(sections: &[AccountSection]) -> std::result::Result<(), &'static str> {
    if sections.is_empty() {
        return Ok(());
    }
    if sections.len() != 4 {
        return Err("ACCESS_ACCOUNT_SECTION_LAYOUT_INVALID");
    }
    for (i, section) in sections.iter().enumerate() {
        if sections[..i].iter().any(|other| other.kind == section.kind)
            || (section.collapse_when_empty
                && !matches!(
                    section.kind,
                    AccountSectionKind::Relations | AccountSectionKind::Work
                ))
        {
            return Err("ACCESS_ACCOUNT_SECTION_LAYOUT_INVALID");
        }
    }
    Ok(())
}

fn validate_account_views(views: &[AccountListView]) -> std::result::Result<(), &'static str> {
    if views.len() > 32 {
        return Err("ACCESS_ACCOUNT_LIST_VIEW_LIMIT");
    }
    let mut keys = std::collections::BTreeSet::new();
    let mut names = std::collections::BTreeSet::new();
    for view in views {
        if !valid_key(&view.key)
            || view.name.is_empty()
            || view.name.chars().count() > 80
            || view.name.trim() != view.name
            || view.name.chars().any(char::is_control)
            || view.search.chars().count() > 200
            || view.search.trim() != view.search
            || view.search.chars().any(char::is_control)
        {
            return Err("ACCESS_ACCOUNT_LIST_VIEW_INVALID");
        }
        if !keys.insert(view.key.as_str()) || !names.insert(view.name.to_lowercase()) {
            return Err("ACCESS_ACCOUNT_LIST_VIEW_DUPLICATE");
        }
    }
    Ok(())
}

fn validate_account_fields(fields: &[AccountField]) -> std::result::Result<(), &'static str> {
    if fields.len() > 32 {
        return Err("ACCESS_ACCOUNT_FIELD_LIMIT");
    }
    let mut keys = std::collections::BTreeSet::new();
    let mut labels = std::collections::BTreeSet::new();
    for field in fields {
        if !valid_key(&field.key)
            || field.label.is_empty()
            || field.label.trim() != field.label
            || field.label.chars().count() > 80
            || field.label.chars().any(char::is_control)
        {
            return Err("ACCESS_ACCOUNT_FIELD_INVALID");
        }
        if !keys.insert(field.key.as_str()) || !labels.insert(field.label.to_lowercase()) {
            return Err("ACCESS_ACCOUNT_FIELD_DUPLICATE");
        }
        let valid = match field.kind {
            AccountFieldKind::Text => {
                field.integer_min.is_none()
                    && field.integer_max.is_none()
                    && field.text_max_length.is_none_or(|v| (1..=240).contains(&v))
            }
            AccountFieldKind::Integer => {
                field.text_max_length.is_none()
                    && field.integer_min.unwrap_or(i32::MIN)
                        <= field.integer_max.unwrap_or(i32::MAX)
            }
            AccountFieldKind::Boolean => {
                field.text_max_length.is_none()
                    && field.integer_min.is_none()
                    && field.integer_max.is_none()
            }
        };
        if !valid {
            return Err("ACCESS_ACCOUNT_FIELD_CONSTRAINT_INVALID");
        }
    }
    Ok(())
}

#[derive(Clone, Debug, Deserialize, Serialize)]
pub(super) struct Values {
    pub workspace_name: String,
    pub format_locale: String,
    pub home_section: String,
    pub navigation_profile: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub display_timezone: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub automation_history_view: String,
    #[serde(default, skip_serializing_if = "is_zero")]
    pub automation_paused: i32,
    #[serde(
        default,
        deserialize_with = "decode_list",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub account_sections: Vec<AccountSection>,
    #[serde(
        default,
        deserialize_with = "decode_list",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub account_list_views: Vec<AccountListView>,
    #[serde(
        default,
        deserialize_with = "decode_list",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub account_fields: Vec<AccountField>,
    #[serde(
        default,
        deserialize_with = "decode_list",
        skip_serializing_if = "Vec::is_empty"
    )]
    pub account_form_fields: Vec<AccountFormField>,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub process_text_field: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub process_number_field: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_number_min: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_number_max: Option<i32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub process_text_max_length: Option<i32>,
}

fn is_zero(value: &i32) -> bool {
    *value == 0
}

impl Values {
    pub(super) fn content_digest(&self) -> std::result::Result<String, serde_json::Error> {
        let bytes = serde_json::to_vec(&("crm.workspace.settings/v1", self))?;
        Ok(format!("{:x}", Sha256::digest(bytes)))
    }

    pub(super) fn validate(&self) -> std::result::Result<(), &'static str> {
        if !matches!(self.automation_paused, 0 | 1)
            || self.workspace_name.is_empty()
            || self.workspace_name.trim() != self.workspace_name
            || self.workspace_name.chars().count() > 80
            || self.workspace_name.chars().any(char::is_control)
            || !matches!(self.format_locale.as_str(), "ru-RU" | "en-GB" | "pl-PL")
            || !matches!(
                self.home_section.as_str(),
                "accounts"
                    | "workday"
                    | "sales"
                    | "tasks"
                    | "service"
                    | "projects"
                    | "customer-success"
                    | "insights"
            )
            || !matches!(
                self.navigation_profile.as_str(),
                "standard" | "sales" | "service" | "operations"
            )
            || !matches!(
                self.display_timezone.as_str(),
                "" | "UTC"
                    | "Europe/Warsaw"
                    | "Europe/Minsk"
                    | "Europe/London"
                    | "America/New_York"
                    | "America/Los_Angeles"
                    | "Asia/Dubai"
                    | "Asia/Singapore"
            )
            || !matches!(
                self.automation_history_view.as_str(),
                "" | "pending"
                    | "errors"
                    | "cancelled"
                    | "committed"
                    | "no_action"
                    | "unknown_admissions"
                    | "reconcile"
                    | "stopped"
            )
        {
            return Err("ACCESS_WORKSPACE_VALUES_INVALID");
        }
        validate_account_sections(&self.account_sections)?;
        validate_account_views(&self.account_list_views)?;
        validate_account_fields(&self.account_fields)?;
        validate_account_form(&self.account_form_fields)?;
        for label in [&self.process_text_field, &self.process_number_field] {
            if label.trim() != label
                || label.chars().count() > 60
                || label.chars().any(char::is_control)
            {
                return Err("ACCESS_PROCESS_FIELD_LABEL_INVALID");
            }
        }
        if !self.process_text_field.is_empty()
            && self.process_text_field.to_lowercase() == self.process_number_field.to_lowercase()
        {
            return Err("ACCESS_PROCESS_FIELD_LABEL_DUPLICATE");
        }
        if self
            .process_text_max_length
            .is_some_and(|max| !(1..=240).contains(&max) || self.process_text_field.is_empty())
        {
            return Err("ACCESS_PROCESS_TEXT_LENGTH_INVALID");
        }
        let min = self.process_number_min.unwrap_or(0);
        let max = self.process_number_max.unwrap_or(1_000_000);
        if !(0..=1_000_000).contains(&min)
            || !(min..=1_000_000).contains(&max)
            || (self.process_number_field.is_empty()
                && (self.process_number_min.is_some() || self.process_number_max.is_some()))
        {
            return Err("ACCESS_PROCESS_NUMBER_RANGE_INVALID");
        }
        Ok(())
    }

    pub(super) fn accepts_process_text(&self, value: &str) -> bool {
        value.chars().count() <= self.process_text_max_length.unwrap_or(240) as usize
    }

    pub(super) fn accepts_process_number(&self, value: Option<i64>) -> bool {
        value.is_none_or(|number| {
            (i64::from(self.process_number_min.unwrap_or(0))
                ..=i64::from(self.process_number_max.unwrap_or(1_000_000)))
                .contains(&number)
        })
    }
}

#[derive(Deserialize)]
pub(super) struct Publication {
    pub version: i64,
    #[serde(flatten)]
    pub values: Values,
    pub actor: String,
    pub request_id: String,
    idem_digest: String,
}

fn defaults() -> Publication {
    Publication {
        version: 0,
        values: Values {
            workspace_name: "CRM".into(),
            format_locale: "ru-RU".into(),
            home_section: "accounts".into(),
            navigation_profile: "standard".into(),
            display_timezone: String::new(),
            automation_history_view: String::new(),
            automation_paused: 0,
            account_sections: Vec::new(),
            account_list_views: Vec::new(),
            account_fields: Vec::new(),
            account_form_fields: Vec::new(),
            process_text_field: String::new(),
            process_number_field: String::new(),
            process_number_min: None,
            process_number_max: None,
            process_text_max_length: None,
        },
        actor: String::new(),
        request_id: String::new(),
        idem_digest: String::new(),
    }
}

pub(super) async fn read(
    db: &D1Database,
    tenant: &str,
    version: Option<i64>,
) -> Result<Option<Publication>> {
    if version == Some(0) {
        return Ok(Some(defaults()));
    }
    let row = bind(
        db,
        "SELECT version,workspace_name,format_locale,home_section,navigation_profile,display_timezone,automation_history_view,automation_paused,account_sections,account_list_views,account_fields,account_form_fields,process_text_field,process_number_field,process_number_min,process_number_max,process_text_max_length,actor,request_id,idem_digest FROM crm_access_workspace_versions WHERE tenant=?1 AND (?2 IS NULL OR version=?2) ORDER BY version DESC LIMIT 1",
        &[
            JsValue::from_str(tenant),
            version.map_or(JsValue::NULL, |v| JsValue::from_f64(v as f64)),
        ],
    )?
    .first::<Publication>(None)
    .await?;
    Ok(if version.is_none() {
        Some(row.unwrap_or_else(defaults))
    } else {
        row
    })
}

pub(super) async fn list(
    db: &D1Database,
    tenant: &str,
    before: Option<i64>,
    size: usize,
) -> Result<(Vec<Publication>, Option<i64>)> {
    let rows = bind(
        db,
        "SELECT version,workspace_name,format_locale,home_section,navigation_profile,display_timezone,automation_history_view,automation_paused,account_sections,account_list_views,account_fields,account_form_fields,process_text_field,process_number_field,process_number_min,process_number_max,process_text_max_length,actor,request_id,idem_digest FROM crm_access_workspace_versions WHERE tenant=?1 AND (?2 IS NULL OR version<?2) ORDER BY version DESC LIMIT ?3",
        &[
            JsValue::from_str(tenant),
            before.map_or(JsValue::NULL, |v| JsValue::from_f64(v as f64)),
            JsValue::from_f64((size + 1) as f64),
        ],
    )?
    .all()
    .await?
    .results::<Publication>()?;
    let next = if rows.len() > size {
        rows.get(size - 1).map(|row| row.version)
    } else {
        None
    };
    Ok((rows.into_iter().take(size).collect(), next))
}

#[derive(Deserialize)]
pub(super) struct AuditEvent {
    pub id: String,
    pub action: String,
    pub subject_id: String,
    pub created_at: String,
    pub request_id: String,
    pub actor: String,
}

#[derive(Clone, Copy)]
pub(super) enum AuditScope {
    All,
    Access,
    Automation,
}

impl AuditScope {
    fn predicate(self) -> String {
        const ACCESS: &str = "action IN ('access.member.provision','access.member.update','access.team.create','access.team.update','access.workspace.publish')";
        // Include governed operator decisions, not ordinary automated Task
        // writes or the high-volume scheduler admission journal.
        const AUTOMATION: &str = concat!(
            "action IN ('automation.draft.save','activities.automation.rule.create',",
            "'activities.automation.rule.update','activities.automation.run.cancel',",
            "'activities.automation.approval.approve','activities.automation.approval.reject',",
            "'activities.automation.approval.delegate','activities.automation.approval.escalate',",
            "'activities.automation.approval.expire','activities.automation.action.recovery')"
        );
        match self {
            Self::All => format!("({ACCESS} OR {AUTOMATION})"),
            Self::Access => ACCESS.to_owned(),
            Self::Automation => AUTOMATION.to_owned(),
        }
    }
}

pub(super) async fn audit_page(
    db: &D1Database,
    tenant: &str,
    scope: AuditScope,
    operation_id: &str,
    subject_id: &str,
    cursor: &str,
    size: usize,
) -> std::result::Result<(Vec<AuditEvent>, Option<String>), connectrpc::ConnectError> {
    use connectrpc::ConnectError;
    if operation_id.chars().count() > 200
        || operation_id.trim() != operation_id
        || operation_id.chars().any(char::is_control)
    {
        return Err(ConnectError::invalid_argument(
            "ADMINISTRATIVE_AUDIT_OPERATION_ID_INVALID",
        ));
    }
    if subject_id.chars().count() > 200
        || subject_id.trim() != subject_id
        || subject_id.chars().any(char::is_control)
    {
        return Err(ConnectError::invalid_argument(
            "ADMINISTRATIVE_AUDIT_SUBJECT_ID_INVALID",
        ));
    }
    let predicate = scope.predicate();
    let unavailable = |_| ConnectError::unavailable("ADMINISTRATIVE_AUDIT_READ_FAILED");
    let before = if cursor.is_empty() {
        None
    } else {
        if cursor.len() != 32 || !cursor.bytes().all(|b| b.is_ascii_hexdigit()) {
            return Err(ConnectError::invalid_argument(
                "ADMINISTRATIVE_AUDIT_CURSOR_INVALID",
            ));
        }
        let row = bind(
            db,
            &format!("SELECT id,action,subject_id,created_at,COALESCE(request_id,'') AS request_id,COALESCE(actor,'') AS actor FROM crm_audit WHERE tenant_id=?1 AND id=?2 AND {predicate} AND (?3='' OR id=?3 OR request_id=?3) AND (?4='' OR subject_id=?4)"),
            &[
                JsValue::from_str(tenant),
                JsValue::from_str(cursor),
                JsValue::from_str(operation_id),
                JsValue::from_str(subject_id),
            ],
        )
        .map_err(unavailable)?
        .first::<AuditEvent>(None)
        .await
        .map_err(unavailable)?
        .ok_or_else(|| ConnectError::invalid_argument("ADMINISTRATIVE_AUDIT_CURSOR_INVALID"))?;
        Some(row.created_at)
    };
    let rows = bind(
        db,
        &format!("SELECT id,action,subject_id,created_at,COALESCE(request_id,'') AS request_id,COALESCE(actor,'') AS actor FROM crm_audit WHERE tenant_id=?1 AND {predicate} AND (?2 IS NULL OR (created_at,id)<(?2,?3)) AND (?5='' OR id=?5 OR request_id=?5) AND (?6='' OR subject_id=?6) ORDER BY created_at DESC,id DESC LIMIT ?4"),
        &[
            JsValue::from_str(tenant),
            before.as_deref().map_or(JsValue::NULL, JsValue::from_str),
            JsValue::from_str(cursor),
            JsValue::from_f64((size + 1) as f64),
            JsValue::from_str(operation_id),
            JsValue::from_str(subject_id),
        ],
    )
    .map_err(unavailable)?
    .all()
    .await
    .map_err(unavailable)?
    .results::<AuditEvent>()
    .map_err(unavailable)?;
    let next = if rows.len() > size {
        rows.get(size - 1).map(|row| row.id.clone())
    } else {
        None
    };
    Ok((rows.into_iter().take(size).collect(), next))
}

pub(super) async fn receipt(
    db: &D1Database,
    tenant: &str,
    key: &str,
) -> Result<Option<Publication>> {
    bind(
        db,
        "SELECT version,workspace_name,format_locale,home_section,navigation_profile,display_timezone,automation_history_view,automation_paused,account_sections,account_list_views,account_fields,account_form_fields,process_text_field,process_number_field,process_number_min,process_number_max,process_text_max_length,actor,request_id,idem_digest FROM crm_access_workspace_versions WHERE tenant=? AND idem_key=?",
        &[JsValue::from_str(tenant), JsValue::from_str(key)],
    )?
    .first::<Publication>(None)
    .await
}

fn unconfirmed(reason: ReceiptUncertainty) -> OwnerFailure {
    OwnerFailure::Write(MutationFailure::CommitUnconfirmed {
        code: "ACCESS_WORKSPACE_WRITE_UNCONFIRMED",
        reason,
    })
}

fn check_receipt(
    saved: Publication,
    digest: &str,
    trace: Option<&str>,
) -> std::result::Result<Publication, OwnerFailure> {
    if saved.idem_digest != digest {
        return Err(OwnerFailure::domain(
            "IDEMPOTENCY_CONFLICT",
            ErrorCode::Aborted,
        ));
    }
    if saved.version <= 0
        || saved.values.validate().is_err()
        || saved.request_id.is_empty()
        || trace.is_some_and(|request| request != saved.request_id)
    {
        return Err(unconfirmed(ReceiptUncertainty::DecodeFailed));
    }
    Ok(saved)
}

pub(super) async fn publish(
    ctx: &MemberContext<'_>,
    values: Values,
    expected: i64,
    key: &str,
    trace: &str,
) -> std::result::Result<(Publication, bool), OwnerFailure> {
    values
        .validate()
        .map_err(|code| OwnerFailure::domain(code, ErrorCode::InvalidArgument))?;
    if !(0..9_007_199_254_740_991).contains(&expected) {
        return Err(OwnerFailure::domain(
            "ACCESS_WORKSPACE_VERSION_INVALID",
            ErrorCode::InvalidArgument,
        ));
    }
    let active_admin = access_members::get(ctx.db, ctx.tenant, ctx.actor)
        .await
        .map_err(|_| unconfirmed(ReceiptUncertainty::ReadFailed))?
        .is_some_and(|member| member.active == 1 && member.role == "admin");
    if !active_admin {
        return Err(OwnerFailure::domain(
            "ACCESS_WORKSPACE_ADMIN_REQUIRED",
            ErrorCode::PermissionDenied,
        ));
    }
    let encoded = serde_json::to_vec(&("publish_workspace", ctx.actor, expected, &values))
        .map_err(|_| unconfirmed(ReceiptUncertainty::AdapterFailed))?;
    let digest = format!("{:x}", Sha256::digest(encoded));
    if let Some(prior) = receipt(ctx.db, ctx.tenant, key)
        .await
        .map_err(|_| unconfirmed(ReceiptUncertainty::ReadFailed))?
    {
        return Ok((check_receipt(prior, &digest, None)?, true));
    }
    let account_sections = serde_json::to_string(&values.account_sections)
        .map_err(|_| unconfirmed(ReceiptUncertainty::AdapterFailed))?;
    let account_list_views = serde_json::to_string(&values.account_list_views)
        .map_err(|_| unconfirmed(ReceiptUncertainty::AdapterFailed))?;
    let account_form_fields = serde_json::to_string(&values.account_form_fields)
        .map_err(|_| unconfirmed(ReceiptUncertainty::AdapterFailed))?;
    let account_fields = serde_json::to_string(&values.account_fields)
        .map_err(|_| unconfirmed(ReceiptUncertainty::AdapterFailed))?;
    let write = bind(
        ctx.db,
        concat!(
            "INSERT INTO crm_access_workspace_versions(tenant,version,workspace_name,format_locale,home_section,actor,request_id,idem_key,idem_digest,navigation_profile,display_timezone,automation_history_view,automation_paused,account_sections,account_list_views,account_fields,account_form_fields,process_text_field,process_number_field,process_number_min,process_number_max,process_text_max_length)",
            " SELECT ?1,?2+1,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13,?14,?15,?16,?17,?18,?19,?20,?21,?22",
            " WHERE COALESCE((SELECT MAX(version) FROM crm_access_workspace_versions WHERE tenant=?1),0)=?2",
            " AND EXISTS(SELECT 1 FROM crm_users WHERE tenant_id=?1 AND email=?6 AND active=1 AND role='admin')",
            " ON CONFLICT DO NOTHING"
        ),
        &[
            JsValue::from_str(ctx.tenant),
            JsValue::from_f64(expected as f64),
            JsValue::from_str(&values.workspace_name),
            JsValue::from_str(&values.format_locale),
            JsValue::from_str(&values.home_section),
            JsValue::from_str(ctx.actor),
            JsValue::from_str(trace),
            JsValue::from_str(key),
            JsValue::from_str(&digest),
            JsValue::from_str(&values.navigation_profile),
            JsValue::from_str(&values.display_timezone),
            JsValue::from_str(&values.automation_history_view),
            JsValue::from_f64(f64::from(values.automation_paused)),
            JsValue::from_str(&account_sections),
            JsValue::from_str(&account_list_views),
            JsValue::from_str(&account_fields),
            JsValue::from_str(&account_form_fields),
            JsValue::from_str(&values.process_text_field),
            JsValue::from_str(&values.process_number_field),
            values
                .process_number_min
                .map_or(JsValue::NULL, |v| JsValue::from_f64(f64::from(v))),
            values
                .process_number_max
                .map_or(JsValue::NULL, |v| JsValue::from_f64(f64::from(v))),
            values
                .process_text_max_length
                .map_or(JsValue::NULL, |v| JsValue::from_f64(f64::from(v))),
        ],
    )
    .map_err(|_| unconfirmed(ReceiptUncertainty::AdapterFailed))?
    .run()
    .await;
    match d1_write::confirm(
        write,
        receipt(ctx.db, ctx.tenant, key),
        "ACCESS_WORKSPACE_VERSION_CONFLICT",
        "ACCESS_WORKSPACE_WRITE_UNCONFIRMED",
    )
    .await
    .map_err(OwnerFailure::Write)?
    {
        Confirmation::Applied => {
            let saved = d1_write::require_receipt(
                receipt(ctx.db, ctx.tenant, key),
                "ACCESS_WORKSPACE_WRITE_UNCONFIRMED",
            )
            .await?;
            Ok((check_receipt(saved, &digest, Some(trace))?, false))
        }
        Confirmation::Replayed(saved) => Ok((check_receipt(saved, &digest, None)?, true)),
    }
}
