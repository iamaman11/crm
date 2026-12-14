//! Account-owner boundary for the existing CRM Communications records.
//! No public route, new policy store or caller-supplied tenant.
use super::{access::Actor, bind, now_nanos, telegram_runtime::RuntimeClient};
use crate::telegram_runtime::{RuntimeClientError, runtime_name};
use crate::telegram_runtime_contract::{
    AuthPhase, AuthProgress, ControlResult, FailureCode, RuntimeCommand,
};
use crm_communications::{
    AccountAssignment, AccountMode, AccountStatus, ActorIdentity, CreateTelegramAccount, GrantId,
    GrantPermission, GrantSubject, TelegramAccount, TelegramAccountId, TelegramUserId, TenantId,
};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use wasm_bindgen::JsValue;
use worker::{D1Database, Env};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerConnectionError {
    NotAuthorized,
    PreferenceRestricted(&'static str),
    InvalidAccount,
    InvalidInput,
    InvalidState,
    Storage,
    IdentityMismatch,
    VersionConflict,
    CommitUnconfirmed,
    Runtime(RuntimeClientError),
    RuntimeRejected(FailureCode),
    ProviderWaitUntil(i64),
}

impl From<RuntimeClientError> for OwnerConnectionError {
    fn from(error: RuntimeClientError) -> Self {
        Self::Runtime(error)
    }
}

type Result<T> = std::result::Result<T, OwnerConnectionError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerOperation {
    Start,
    Poll,
    Password,
    Status,
    Confirm,
}

#[derive(Deserialize)]
struct AccountRow {
    owner_identity: String,
    status: AccountStatus,
    generation: String,
    key_version: Option<u32>,
    session_ref: Option<String>,
    expected_user: Option<String>,
    bound_user: Option<String>,
    version: String,
}

impl AccountRow {
    fn authorize(&self, actor: &Actor, operation: OwnerOperation) -> Result<()> {
        if actor.identity.starts_with("service:") || actor.identity != self.owner_identity {
            return Err(OwnerConnectionError::NotAuthorized);
        }
        let allowed = match operation {
            OwnerOperation::Start => {
                matches!(
                    self.status,
                    AccountStatus::PendingQr
                        | AccountStatus::Active
                        | AccountStatus::ReauthRequired
                )
            }
            OwnerOperation::Poll | OwnerOperation::Password => {
                self.status == AccountStatus::PendingQr
                    || (self.status == AccountStatus::ReauthRequired && self.session_ref.is_none())
            }
            OwnerOperation::Confirm => {
                matches!(
                    self.status,
                    AccountStatus::PendingQr
                        | AccountStatus::PendingIdentityReview
                        | AccountStatus::Active
                ) || (self.status == AccountStatus::ReauthRequired && self.session_ref.is_none())
            }
            OwnerOperation::Status => !matches!(
                self.status,
                AccountStatus::Revoked | AccountStatus::Disabled | AccountStatus::RevocationPending
            ),
        };
        if !allowed {
            return Err(OwnerConnectionError::InvalidState);
        }
        Ok(())
    }

    fn verify_identity(&self, observed: i64) -> Result<()> {
        let observed = TelegramUserId::try_new(observed)
            .map_err(|_| OwnerConnectionError::IdentityMismatch)?;
        for expected in [&self.expected_user, &self.bound_user]
            .into_iter()
            .flatten()
        {
            if expected.parse::<i64>().ok() != Some(observed.get()) {
                return Err(OwnerConnectionError::IdentityMismatch);
            }
        }
        Ok(())
    }

    fn verify_result(&self, result: &ControlResult) -> Result<()> {
        match result {
            ControlResult::Auth {
                progress: AuthProgress::Verified { telegram_user_id },
            } => self.verify_identity(*telegram_user_id),
            ControlResult::Status { status } => {
                if let Some(user_id) = status.telegram_user_id {
                    self.verify_identity(user_id)?;
                }
                Ok(())
            }
            _ => Ok(()),
        }
    }
}

async fn load_owner(
    env: &Env,
    actor: &Actor,
    account_id: &TelegramAccountId,
    operation: OwnerOperation,
) -> Result<(AccountRow, RuntimeClient)> {
    if actor.identity.starts_with("service:") {
        return Err(OwnerConnectionError::NotAuthorized);
    }
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let mut row = account_row(&db, actor, account_id).await?;
    row.authorize(actor, operation)?;
    if operation == OwnerOperation::Start
        && row.status == AccountStatus::ReauthRequired
        && let Some(reference) = row.session_ref.as_deref()
    {
        // The provider already invalidated this generation. Require the old
        // runtime's durable credential retirement before starting its successor.
        let scope = runtime_name(&actor.tenant, account_id.as_str())?;
        let generation = retired_generation(&scope, reference, &row.generation)?;
        let retired = RuntimeClient::new(
            env,
            &actor.tenant,
            account_id.as_str(),
            generation,
            row.key_version.ok_or(OwnerConnectionError::InvalidState)?,
            true,
        )?;
        let request_id = super::native_request_id().map_err(|_| OwnerConnectionError::Storage)?;
        match retired.execute(&request_id, RuntimeCommand::Revoke).await? {
            ControlResult::Auth {
                progress: AuthProgress::Revoked,
            } => {}
            ControlResult::Rejected { code, .. } => {
                return Err(OwnerConnectionError::RuntimeRejected(code));
            }
            _ => return Err(OwnerConnectionError::InvalidState),
        }
        let result = bind(
            &db,
            "UPDATE crm_telegram_accounts SET session_ref=NULL,session_key_version=NULL,\
             version=version+1,updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),\
             updated_by='service:telegram-runtime',request_id=? \
             WHERE tenant=? AND account_id=? AND status='reauth_required' \
             AND session_generation=CAST(? AS INTEGER) AND session_ref=? \
             AND version=CAST(? AS INTEGER)",
            &[
                JsValue::from_str(&now_nanos().to_string()),
                JsValue::from_str(&request_id),
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(account_id.as_str()),
                JsValue::from_str(&row.generation),
                JsValue::from_str(reference),
                JsValue::from_str(&row.version),
            ],
        )
        .map_err(|_| OwnerConnectionError::Storage)?
        .run()
        .await
        .map_err(|_| OwnerConnectionError::Storage)?;
        if result.meta().ok().flatten().and_then(|meta| meta.changes) != Some(1) {
            return Err(OwnerConnectionError::VersionConflict);
        }
        row = account_row(&db, actor, account_id).await?;
        row.authorize(actor, operation)?;
    }
    let generation = row
        .generation
        .parse::<u64>()
        .map_err(|_| OwnerConnectionError::InvalidState)?;
    // The initial key version is fixed; existing sessions retain theirs.
    let key_version = row.key_version.unwrap_or(1);
    let runtime = RuntimeClient::new(
        env,
        &actor.tenant,
        account_id.as_str(),
        generation,
        key_version,
        row.session_ref.is_some()
            || !matches!(
                row.status,
                AccountStatus::PendingQr | AccountStatus::ReauthRequired
            ),
    )?;
    Ok((row, runtime))
}

async fn account_row(
    db: &D1Database,
    actor: &Actor,
    account_id: &TelegramAccountId,
) -> Result<AccountRow> {
    // Cast int64 identifiers to text before crossing the D1/JS boundary.
    // The tenant and owner are always derived from verified Access identity.
    bind(
        db,
        "SELECT owner_identity,status,CAST(session_generation AS TEXT) AS generation,\
         session_key_version AS key_version,session_ref,\
         CAST(expected_telegram_user_id AS TEXT) AS expected_user,\
         CAST(telegram_user_id AS TEXT) AS bound_user,CAST(version AS TEXT) AS version \
         FROM crm_telegram_accounts \
         WHERE tenant=? AND account_id=?",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(account_id.as_str()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<AccountRow>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .ok_or(OwnerConnectionError::NotAuthorized)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerRead {
    Start,
    Poll,
    Status,
}

/// Call only after the central RPC policy has authenticated the caller.
/// This function does not activate the CRM account or issue a mutation receipt.
pub async fn connection(
    env: &Env,
    actor: &Actor,
    account_id: &str,
    request_id: &str,
    operation: OwnerRead,
) -> Result<ControlResult> {
    let account_id =
        TelegramAccountId::try_new(account_id).map_err(|_| OwnerConnectionError::InvalidAccount)?;
    let (operation, command) = match operation {
        OwnerRead::Start => (OwnerOperation::Start, RuntimeCommand::StartQr),
        OwnerRead::Poll => (OwnerOperation::Poll, RuntimeCommand::PollQr),
        OwnerRead::Status => (OwnerOperation::Status, RuntimeCommand::Status),
    };
    let (row, runtime) = load_owner(env, actor, &account_id, operation).await?;
    if operation == OwnerOperation::Status
        && row.status == AccountStatus::ReauthRequired
        && row.session_ref.is_some()
    {
        return Ok(ControlResult::Auth {
            progress: AuthProgress::ReauthRequired,
        });
    }
    let result = runtime.execute(request_id, command).await?;
    row.verify_result(&result)?;
    Ok(result)
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Confirmation {
    pub version: i64,
    pub original_request_id: String,
    pub replayed: bool,
}

#[derive(Deserialize)]
struct ConfirmationReceipt {
    digest: String,
    resource_id: String,
    resource_version: String,
    original_request_id: String,
}

fn confirm_digest(actor: &Actor, account_id: &str, version: i64) -> String {
    let mut digest = Sha256::new();
    for field in [
        actor.tenant.as_bytes(),
        actor.identity.as_bytes(),
        account_id.as_bytes(),
        &version.to_be_bytes(),
    ] {
        digest.update((field.len() as u64).to_be_bytes());
        digest.update(field);
    }
    format!("{:X}", digest.finalize())
}

#[derive(Clone, Copy)]
enum Mutation {
    Start,
    Confirm,
    Disconnect,
    SetGrant,
    RevokeGrant,
    ConfigureIntake,
}

impl Mutation {
    fn name(self) -> &'static str {
        match self {
            Self::Start => "account.start_connection",
            Self::Confirm => "account.confirm_connection",
            Self::Disconnect => "account.disconnect",
            Self::SetGrant => "account.grant.set",
            Self::RevokeGrant => "account.grant.revoke",
            Self::ConfigureIntake => "account.configure_intake",
        }
    }
}

async fn mutation_receipt(
    db: &D1Database,
    actor: &Actor,
    account_id: &str,
    key: &str,
    digest: &str,
    request_id: &str,
    operation: Mutation,
) -> Result<Option<Confirmation>> {
    let receipt = bind(
        db,
        "SELECT hex(payload_digest) AS digest,resource_id,\
         CAST(resource_version AS TEXT) AS resource_version,original_request_id \
         FROM crm_telegram_mutation_receipts \
         WHERE tenant=? AND operation=? AND idempotency_key=?",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(operation.name()),
            JsValue::from_str(key),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<ConfirmationReceipt>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    receipt
        .map(|receipt| {
            if receipt.digest != digest || receipt.resource_id != account_id {
                return Err(OwnerConnectionError::VersionConflict);
            }
            Ok(Confirmation {
                version: receipt
                    .resource_version
                    .parse()
                    .map_err(|_| OwnerConnectionError::Storage)?,
                replayed: receipt.original_request_id != request_id,
                original_request_id: receipt.original_request_id,
            })
        })
        .transpose()
}

/// Admin provisions an account; only its human owner can obtain the QR.
/// Use the original Communications domain constructor and D1 Workforce guards.
pub struct StartAccount {
    pub account_id: TelegramAccountId,
    pub owner: ActorIdentity,
    pub mode: AccountMode,
    pub assignment: Option<AccountAssignment>,
    pub expected_user: Option<TelegramUserId>,
    pub auto_case_queue_id: Option<String>,
}

fn require_admin(actor: &Actor) -> Result<()> {
    if actor.role != "admin" || actor.identity.starts_with("service:") {
        return Err(OwnerConnectionError::NotAuthorized);
    }
    Ok(())
}

pub async fn start_account(
    env: &Env,
    actor: &Actor,
    input: StartAccount,
    request_id: &str,
    key: &str,
) -> Result<Confirmation> {
    require_admin(actor)?;
    if !(8..=120).contains(&key.len()) {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let timestamp = now_nanos();
    let account = TelegramAccount::create(CreateTelegramAccount {
        tenant_id: TenantId::try_new(&actor.tenant)
            .map_err(|_| OwnerConnectionError::InvalidInput)?,
        account_id: input.account_id.clone(),
        owner_identity: input.owner.clone(),
        expected_telegram_user_id: input.expected_user,
        mode: input.mode.clone(),
        assignment: input.assignment.clone(),
        occurred_at_unix_nanos: timestamp,
    })
    .map_err(|_| OwnerConnectionError::InvalidInput)?;
    let mode = match account.mode() {
        AccountMode::Shared => "shared",
        AccountMode::Personal => "personal",
    };
    let (kind, assignment_id) = match account.assignment() {
        None => (None, None),
        Some(AccountAssignment::Employee(identity)) => (Some("employee"), Some(identity.as_str())),
        Some(AccountAssignment::Team(team)) => (Some("team"), Some(team.as_str())),
    };
    let expected = input.expected_user.map(|value| value.get().to_string());
    let mut hasher = Sha256::new();
    for field in [
        actor.tenant.as_str(),
        actor.identity.as_str(),
        input.account_id.as_str(),
        input.owner.as_str(),
        mode,
        kind.unwrap_or(""),
        assignment_id.unwrap_or(""),
        expected.as_deref().unwrap_or(""),
    ] {
        hasher.update((field.len() as u64).to_be_bytes());
        hasher.update(field.as_bytes());
    }
    if let Some(queue) = input.auto_case_queue_id.as_deref() {
        hasher.update((queue.len() as u64).to_be_bytes());
        hasher.update(queue.as_bytes());
    }
    let digest = format!("{:X}", hasher.finalize());
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    if let Some(receipt) = mutation_receipt(
        &db,
        actor,
        input.account_id.as_str(),
        key,
        &digest,
        request_id,
        Mutation::Start,
    )
    .await?
    {
        return Ok(receipt);
    }
    if let Some(queue) = input.auto_case_queue_id.as_deref() {
        let ctx = crate::support_cases::Context {
            db: &db,
            tenant: &actor.tenant,
            actor: &actor.identity,
            request_id,
            key,
        };
        crate::support_cases::assignment(&ctx, queue, None)
            .await
            .map_err(|_| OwnerConnectionError::Storage)?
            .map_err(|_| OwnerConnectionError::InvalidInput)?;
    }
    let nullable = |value: Option<&str>| value.map_or(JsValue::NULL, JsValue::from_str);
    let insert = bind(
        &db,
        "INSERT INTO crm_telegram_accounts \
         (tenant,account_id,owner_identity,expected_telegram_user_id,mode,assignment_kind,assignment_id,\
          status,created_at,updated_at,created_by,updated_by,request_id,auto_case_queue_id) \
         SELECT ?,?,?,CAST(? AS INTEGER),?,?,?,'pending_qr',CAST(? AS INTEGER),CAST(? AS INTEGER),?,?,?,? \
         WHERE EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=? AND u.email=? \
         AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%') \
         AND EXISTS (SELECT 1 FROM crm_users owner WHERE owner.tenant_id=? \
         AND owner.email=? AND owner.active=1 AND owner.email NOT LIKE 'service:%')",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(input.account_id.as_str()),
            JsValue::from_str(input.owner.as_str()),
            nullable(expected.as_deref()),
            JsValue::from_str(mode),
            nullable(kind),
            nullable(assignment_id),
            JsValue::from_str(&timestamp.to_string()),
            JsValue::from_str(&timestamp.to_string()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(request_id),
            nullable(input.auto_case_queue_id.as_deref()),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(input.owner.as_str()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let digest_bytes = js_sys::Uint8Array::from(hex_digest_bytes(&digest)?.as_slice());
    let receipt = bind(
        &db,
        "INSERT INTO crm_telegram_mutation_receipts \
         (tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id,\
          resource_version,original_request_id,created_at) \
         SELECT tenant,'account.start_connection',?,?,'account',account_id,version,request_id,updated_at \
         FROM crm_telegram_accounts WHERE tenant=? AND account_id=? AND request_id=? AND version=1 \
         AND changes()=1",
        &[
            JsValue::from_str(key),
            digest_bytes.buffer().into(),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(input.account_id.as_str()),
            JsValue::from_str(request_id),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let _write = db.batch(vec![insert, receipt]).await;
    match mutation_receipt(
        &db,
        actor,
        input.account_id.as_str(),
        key,
        &digest,
        request_id,
        Mutation::Start,
    )
    .await
    {
        Ok(Some(confirmed)) => Ok(confirmed),
        Err(OwnerConnectionError::VersionConflict) => Err(OwnerConnectionError::VersionConflict),
        _ => Err(OwnerConnectionError::CommitUnconfirmed),
    }
}

/// Change only the original account's intake policy; never restart its session.
pub async fn configure_intake(
    env: &Env,
    actor: &Actor,
    account_id: &TelegramAccountId,
    queue: Option<&str>,
    expected: i64,
    request_id: &str,
    key: &str,
) -> Result<Confirmation> {
    require_admin(actor)?;
    if expected <= 0 || !(8..=120).contains(&key.len()) {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let next = expected
        .checked_add(1)
        .ok_or(OwnerConnectionError::VersionConflict)?;
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let digest = grant_digest(&[
        &actor.tenant,
        &actor.identity,
        account_id.as_str(),
        &expected.to_string(),
        if queue.is_some() {
            "enabled"
        } else {
            "disabled"
        },
        queue.unwrap_or(""),
    ]);
    if let Some(saved) = mutation_receipt(
        &db,
        actor,
        account_id.as_str(),
        key,
        &digest,
        request_id,
        Mutation::ConfigureIntake,
    )
    .await?
    {
        return Ok(saved);
    }
    let current = account_snapshot(env, actor, account_id.as_str()).await?;
    if current.version.parse::<i64>().ok() != Some(expected) {
        return Err(OwnerConnectionError::VersionConflict);
    }
    if current.auto_case_queue_id.as_deref() == queue
        || matches!(
            current.status.as_str(),
            "revocation_pending" | "revoked" | "disabled"
        )
    {
        return Err(OwnerConnectionError::InvalidInput);
    }
    if let Some(queue) = queue {
        let ctx = crate::support_cases::Context {
            db: &db,
            tenant: &actor.tenant,
            actor: &actor.identity,
            request_id,
            key,
        };
        crate::support_cases::assignment(&ctx, queue, None)
            .await
            .map_err(|_| OwnerConnectionError::Storage)?
            .map_err(|_| OwnerConnectionError::InvalidInput)?;
    }
    let update = bind(
        &db,
        "UPDATE crm_telegram_accounts SET auto_case_queue_id=?,intake_config_version=intake_config_version+1,\
         intake_configured_by=?,version=version+1,updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),\
         updated_by=?,request_id=? WHERE tenant=? AND account_id=? AND version=CAST(? AS INTEGER) \
         AND EXISTS(SELECT 1 FROM crm_users u WHERE u.tenant_id=crm_telegram_accounts.tenant \
         AND u.email=? AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')",
        &[
            queue.map_or(JsValue::NULL, JsValue::from_str),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&now_nanos().to_string()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(account_id.as_str()),
            JsValue::from_str(&expected.to_string()),
            JsValue::from_str(&actor.identity),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let digest_bytes = js_sys::Uint8Array::from(hex_digest_bytes(&digest)?.as_slice());
    let receipt = bind(
        &db,
        "INSERT INTO crm_telegram_mutation_receipts \
         (tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id,\
          resource_version,original_request_id,created_at) \
         SELECT tenant,'account.configure_intake',?,?,'account',account_id,version,request_id,updated_at \
         FROM crm_telegram_accounts WHERE tenant=? AND account_id=? AND request_id=? AND version=CAST(? AS INTEGER) \
         AND changes()=1",
        &[
            JsValue::from_str(key),
            digest_bytes.buffer().into(),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(account_id.as_str()),
            JsValue::from_str(request_id),
            JsValue::from_str(&next.to_string()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let _write = db.batch(vec![update, receipt]).await;
    if let Some(saved) = mutation_receipt(
        &db,
        actor,
        account_id.as_str(),
        key,
        &digest,
        request_id,
        Mutation::ConfigureIntake,
    )
    .await?
    {
        return Ok(saved);
    }
    if account_snapshot(env, actor, account_id.as_str())
        .await?
        .version
        .parse::<i64>()
        .ok()
        != Some(expected)
    {
        return Err(OwnerConnectionError::VersionConflict);
    }
    Err(OwnerConnectionError::CommitUnconfirmed)
}

/// Effective rights are a projection of live Workforce and account grants.
/// Admin status or account ownership alone never grants access to messages.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct AccountAccess {
    pub read: bool,
    pub reply: bool,
}

impl AccountAccess {
    fn from_grant(status: AccountStatus, grant: GrantPermission) -> Self {
        Self {
            read: matches!(status, AccountStatus::Active | AccountStatus::SyncGap),
            reply: status == AccountStatus::Active && grant == GrantPermission::Reply,
        }
    }
}

#[derive(Deserialize)]
struct EffectiveGrant {
    status: AccountStatus,
    permission: GrantPermission,
}

pub(crate) const LIVE_GRANT_PREDICATE: &str = "g.status='active' \
     AND (a.mode='shared' OR (g.subject_kind=a.assignment_kind AND g.subject_id=a.assignment_id)) \
     AND ((g.subject_kind='employee' AND g.subject_id=u.email) OR \
     (g.subject_kind='team' AND EXISTS (SELECT 1 FROM crm_access_teams tm \
     JOIN json_each(tm.state,'$.member_emails') m WHERE tm.tenant=a.tenant \
     AND tm.id=g.subject_id AND json_extract(tm.state,'$.active')=1 AND m.value=u.email)))";

/// SQL fragment for reads with account alias a and the verified human
/// identity at the single placeholder. Administration is not a read grant.
/// Use the caller's fixed SQL parameter layout; never take this from input.
/// Numbered bindings are required in queries composed with other CTEs.
pub(crate) fn read_grant_exists(identity_parameter: &str) -> String {
    format!(
        "EXISTS (SELECT 1 FROM crm_telegram_account_readers r \
         WHERE r.tenant=a.tenant AND r.account_id=a.account_id AND r.identity={identity_parameter})"
    )
}

/// This check is for reads and UI projection. A queued send must still
/// recheck current membership and grants atomically in its D1 write.
pub async fn account_access(env: &Env, actor: &Actor, account_id: &str) -> Result<AccountAccess> {
    let account_id =
        TelegramAccountId::try_new(account_id).map_err(|_| OwnerConnectionError::InvalidAccount)?;
    if actor.identity.starts_with("service:") {
        return Err(OwnerConnectionError::NotAuthorized);
    }
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let sql = format!(
        "SELECT a.status,g.permission FROM crm_telegram_accounts a \
         JOIN crm_telegram_account_grants g ON g.tenant=a.tenant AND g.account_id=a.account_id \
         JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=? AND u.active=1 \
         WHERE a.tenant=? AND a.account_id=? AND {LIVE_GRANT_PREDICATE} \
         ORDER BY CASE g.permission WHEN 'reply' THEN 0 ELSE 1 END LIMIT 1"
    );
    let grant = bind(
        &db,
        &sql,
        &[
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(account_id.as_str()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<EffectiveGrant>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?;
    Ok(grant.map_or(
        AccountAccess {
            read: false,
            reply: false,
        },
        |grant| AccountAccess::from_grant(grant.status, grant.permission),
    ))
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct GrantMutation {
    pub grant_id: GrantId,
    pub receipt: Confirmation,
}

fn grant_digest(fields: &[&str]) -> String {
    let mut hash = Sha256::new();
    for field in fields {
        hash.update((field.len() as u64).to_be_bytes());
        hash.update(field.as_bytes());
    }
    format!("{:X}", hash.finalize())
}

fn new_grant_id(actor: &Actor, key: &str) -> Result<GrantId> {
    let hash = grant_digest(&[&actor.tenant, &actor.identity, key]);
    GrantId::try_new(format!("telegram-grant-{}", hash.to_ascii_lowercase()))
        .map_err(|_| OwnerConnectionError::InvalidInput)
}

/// Admin grants READ or REPLY to a current employee/team. D1 atomically
/// enforces Workforce membership and Personal assignment constraints.
pub async fn set_grant(
    env: &Env,
    actor: &Actor,
    account_id: &TelegramAccountId,
    subject: &GrantSubject,
    permission: GrantPermission,
    request_id: &str,
    key: &str,
) -> Result<GrantMutation> {
    require_admin(actor)?;
    if !(8..=120).contains(&key.len()) {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let id = new_grant_id(actor, key)?;
    let (kind, subject_id) = match subject {
        GrantSubject::Employee(identity) => ("employee", identity.as_str()),
        GrantSubject::Team(team) => ("team", team.as_str()),
    };
    let permission = match permission {
        GrantPermission::Read => "read",
        GrantPermission::Reply => "reply",
    };
    let digest = grant_digest(&[
        &actor.tenant,
        &actor.identity,
        account_id.as_str(),
        kind,
        subject_id,
        permission,
    ]);
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    if let Some(receipt) = mutation_receipt(
        &db,
        actor,
        id.as_str(),
        key,
        &digest,
        request_id,
        Mutation::SetGrant,
    )
    .await?
    {
        return Ok(GrantMutation {
            grant_id: id,
            receipt,
        });
    }
    let now = now_nanos().to_string();
    let insert = bind(
        &db,
        "INSERT INTO crm_telegram_account_grants \
         (tenant,grant_id,account_id,subject_kind,subject_id,permission,status,\
          created_at,updated_at,created_by,updated_by,request_id) \
         SELECT ?,?,?,?,?,?,'active',CAST(? AS INTEGER),CAST(? AS INTEGER),?,?,? \
         WHERE EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=? AND u.email=? \
         AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%')",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(id.as_str()),
            JsValue::from_str(account_id.as_str()),
            JsValue::from_str(kind),
            JsValue::from_str(subject_id),
            JsValue::from_str(permission),
            JsValue::from_str(&now),
            JsValue::from_str(&now),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(&actor.identity),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let receipt = grant_receipt_statement(
        &db,
        GrantReceiptContext {
            actor,
            id: &id,
            key,
            digest: &digest,
            request_id,
            operation: Mutation::SetGrant,
            version: 1,
        },
    )?;
    let _write = db.batch(vec![insert, receipt]).await;
    finish_grant(&db, actor, id, key, &digest, request_id, Mutation::SetGrant).await
}

struct GrantReceiptContext<'a> {
    actor: &'a Actor,
    id: &'a GrantId,
    key: &'a str,
    digest: &'a str,
    request_id: &'a str,
    operation: Mutation,
    version: i64,
}

fn grant_receipt_statement(
    db: &D1Database,
    context: GrantReceiptContext<'_>,
) -> Result<worker::d1::D1PreparedStatement> {
    let GrantReceiptContext {
        actor,
        id,
        key,
        digest,
        request_id,
        operation,
        version,
    } = context;
    let bytes = js_sys::Uint8Array::from(hex_digest_bytes(digest)?.as_slice());
    bind(
        db,
        "INSERT INTO crm_telegram_mutation_receipts \
         (tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id,\
          resource_version,original_request_id,created_at) \
         SELECT tenant,?,?,?,'grant',grant_id,version,request_id,updated_at \
         FROM crm_telegram_account_grants WHERE tenant=? AND grant_id=? \
         AND request_id=? AND version=CAST(? AS INTEGER) AND changes()=1",
        &[
            JsValue::from_str(operation.name()),
            JsValue::from_str(key),
            bytes.buffer().into(),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(id.as_str()),
            JsValue::from_str(request_id),
            JsValue::from_str(&version.to_string()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)
}

async fn finish_grant(
    db: &D1Database,
    actor: &Actor,
    id: GrantId,
    key: &str,
    digest: &str,
    request_id: &str,
    operation: Mutation,
) -> Result<GrantMutation> {
    match mutation_receipt(db, actor, id.as_str(), key, digest, request_id, operation).await {
        Ok(Some(receipt)) => Ok(GrantMutation {
            grant_id: id,
            receipt,
        }),
        Err(OwnerConnectionError::VersionConflict) => Err(OwnerConnectionError::VersionConflict),
        _ => Err(OwnerConnectionError::CommitUnconfirmed),
    }
}

/// Revoking a grant preserves the account authorization and the audit history.
pub async fn revoke_grant(
    env: &Env,
    actor: &Actor,
    id: GrantId,
    expected_version: i64,
    request_id: &str,
    key: &str,
) -> Result<GrantMutation> {
    require_admin(actor)?;
    if expected_version <= 0 || !(8..=120).contains(&key.len()) {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let version = expected_version.to_string();
    let digest = grant_digest(&[&actor.tenant, &actor.identity, id.as_str(), &version]);
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    if let Some(receipt) = mutation_receipt(
        &db,
        actor,
        id.as_str(),
        key,
        &digest,
        request_id,
        Mutation::RevokeGrant,
    )
    .await?
    {
        return Ok(GrantMutation {
            grant_id: id,
            receipt,
        });
    }
    let next = expected_version
        .checked_add(1)
        .ok_or(OwnerConnectionError::VersionConflict)?;
    let update = bind(
        &db,
        "UPDATE crm_telegram_account_grants SET status='revoked',version=version+1,\
         updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),updated_by=?,request_id=? \
         WHERE tenant=? AND grant_id=? AND status='active' AND version=CAST(? AS INTEGER) \
         AND EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=crm_telegram_account_grants.tenant \
         AND u.email=? AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%') \
         AND NOT EXISTS (SELECT 1 FROM crm_telegram_mutation_receipts m \
         WHERE m.tenant=crm_telegram_account_grants.tenant AND m.operation='account.grant.revoke' \
         AND m.idempotency_key=?)",
        &[
            JsValue::from_str(&now_nanos().to_string()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(id.as_str()),
            JsValue::from_str(&version),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(key),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let receipt = grant_receipt_statement(
        &db,
        GrantReceiptContext {
            actor,
            id: &id,
            key,
            digest: &digest,
            request_id,
            operation: Mutation::RevokeGrant,
            version: next,
        },
    )?;
    let _write = db.batch(vec![update, receipt]).await;
    finish_grant(
        &db,
        actor,
        id,
        key,
        &digest,
        request_id,
        Mutation::RevokeGrant,
    )
    .await
}

fn confirmed_status(row: &AccountRow, user_id: i64) -> Result<&'static str> {
    row.verify_identity(user_id)?;
    match row.status {
        AccountStatus::PendingQr if row.expected_user.is_some() => Ok("active"),
        AccountStatus::PendingQr => Ok("pending_identity_review"),
        AccountStatus::PendingIdentityReview if row.bound_user.is_some() => Ok("active"),
        AccountStatus::ReauthRequired if row.bound_user.is_some() && row.session_ref.is_none() => {
            Ok("active")
        }
        _ => Err(OwnerConnectionError::InvalidState),
    }
}

/// Confirm only the identity observed by the current, authorized Runtime.
/// No caller-supplied Telegram ID, session reference, generation or key.
/// D1 applies the account CAS and immutable receipt in one atomic batch.
pub async fn confirm_connection(
    env: &Env,
    actor: &Actor,
    account_id: &str,
    request_id: &str,
    expected_version: i64,
    idempotency_key: &str,
) -> Result<Confirmation> {
    if expected_version <= 0 || !(8..=120).contains(&idempotency_key.len()) {
        return Err(OwnerConnectionError::VersionConflict);
    }
    let id =
        TelegramAccountId::try_new(account_id).map_err(|_| OwnerConnectionError::InvalidAccount)?;
    let (row, runtime) = load_owner(env, actor, &id, OwnerOperation::Confirm).await?;
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let digest = confirm_digest(actor, id.as_str(), expected_version);
    if let Some(receipt) = mutation_receipt(
        &db,
        actor,
        id.as_str(),
        idempotency_key,
        &digest,
        request_id,
        Mutation::Confirm,
    )
    .await?
    {
        return Ok(receipt);
    }
    if row.version.parse::<i64>().ok() != Some(expected_version) {
        return Err(OwnerConnectionError::VersionConflict);
    }
    let result = runtime.execute(request_id, RuntimeCommand::Status).await?;
    let user_id = match result {
        ControlResult::Status { status }
            if status.auth_phase == AuthPhase::Verified && status.runner_alive =>
        {
            status
                .telegram_user_id
                .ok_or(OwnerConnectionError::IdentityMismatch)?
        }
        _ => return Err(OwnerConnectionError::InvalidState),
    };
    let next_status = confirmed_status(&row, user_id)?;
    // Establish a durable provider baseline before activating the account.
    // Replayed confirmation may observe, but must never replace, that baseline.
    if next_status == "active" {
        let checkpoint_request =
            super::native_request_id().map_err(|_| OwnerConnectionError::Storage)?;
        match runtime
            .execute(&checkpoint_request, RuntimeCommand::InitializeRecovery)
            .await?
        {
            ControlResult::Recovery {
                outcome: crate::telegram_runtime_contract::RecoveryOutcome::Initialized,
            } => {}
            ControlResult::Rejected { code, .. } => {
                return Err(OwnerConnectionError::RuntimeRejected(code));
            }
            _ => return Err(OwnerConnectionError::InvalidState),
        }
    }
    let scope = runtime_name(&actor.tenant, id.as_str())?;
    let reference = format!("{scope}:{}", row.generation);
    let status = match row.status {
        AccountStatus::PendingQr => "pending_qr",
        AccountStatus::PendingIdentityReview => "pending_identity_review",
        AccountStatus::ReauthRequired => "reauth_required",
        _ => return Err(OwnerConnectionError::InvalidState),
    };
    let timestamp = now_nanos().to_string();
    let version = expected_version.to_string();
    let next_version = expected_version
        .checked_add(1)
        .ok_or(OwnerConnectionError::VersionConflict)?
        .to_string();
    let key_version = row.key_version.unwrap_or(1).to_string();
    let update = bind(
        &db,
        "UPDATE crm_telegram_accounts SET status=?,telegram_user_id=CAST(? AS INTEGER),\
         session_ref=COALESCE(session_ref,?),session_key_version=COALESCE(session_key_version,CAST(? AS INTEGER)),\
         version=version+1,updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),\
         updated_by='service:telegram-runtime',request_id=? \
         WHERE tenant=? AND account_id=? AND owner_identity=? AND status=? \
         AND version=CAST(? AS INTEGER) AND session_generation=CAST(? AS INTEGER) \
         AND EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=crm_telegram_accounts.tenant \
         AND u.email=crm_telegram_accounts.owner_identity AND u.active=1) \
         AND NOT EXISTS (SELECT 1 FROM crm_telegram_mutation_receipts m \
         WHERE m.tenant=crm_telegram_accounts.tenant AND m.operation='account.confirm_connection' \
         AND m.idempotency_key=?)",
        &[
            JsValue::from_str(next_status),
            JsValue::from_str(&user_id.to_string()),
            JsValue::from_str(&reference),
            JsValue::from_str(&key_version),
            JsValue::from_str(&timestamp),
            JsValue::from_str(request_id),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(id.as_str()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(status),
            JsValue::from_str(&version),
            JsValue::from_str(&row.generation),
            JsValue::from_str(idempotency_key),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    // Bind bytes explicitly; D1 receipts require a 32-byte BLOB.
    let digest_bytes = js_sys::Uint8Array::from(hex_digest_bytes(&digest)?.as_slice());
    let receipt = bind(
        &db,
        "INSERT INTO crm_telegram_mutation_receipts \
         (tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id,\
          resource_version,original_request_id,created_at) \
         SELECT tenant,'account.confirm_connection',? ,? ,'account',account_id,version,request_id,updated_at \
         FROM crm_telegram_accounts WHERE tenant=? AND account_id=? \
         AND request_id=? AND version=CAST(? AS INTEGER) AND changes()=1",
        &[
            JsValue::from_str(idempotency_key),
            digest_bytes.buffer().into(),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(id.as_str()),
            JsValue::from_str(request_id),
            JsValue::from_str(&next_version),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?;
    let write = db.batch(vec![update, receipt]).await;
    match mutation_receipt(
        &db,
        actor,
        id.as_str(),
        idempotency_key,
        &digest,
        request_id,
        Mutation::Confirm,
    )
    .await
    {
        Ok(Some(confirmed)) => {
            if next_status == "active"
                && let Err(error) = runtime.request_update_wake().await
            {
                // The activation is already committed. Do not turn a missed
                // notification into a failed mutation or repeat authorization.
                worker::console_error!(
                    "CRM_TELEGRAM_ACTIVATION_WAKE_FAILED request={} code={:?}",
                    request_id,
                    error
                );
            }
            Ok(confirmed)
        }
        Err(OwnerConnectionError::VersionConflict) => Err(OwnerConnectionError::VersionConflict),
        Ok(None) if write.is_ok() => Err(OwnerConnectionError::VersionConflict),
        _ => Err(OwnerConnectionError::CommitUnconfirmed),
    }
}

fn hex_digest_bytes(digest: &str) -> Result<Vec<u8>> {
    (0..digest.len())
        .step_by(2)
        .map(|index| {
            u8::from_str_radix(&digest[index..index + 2], 16)
                .map_err(|_| OwnerConnectionError::Storage)
        })
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DisconnectState {
    Pending,
    ProviderUnconfirmed,
    Revoked,
    AlreadySuperseded,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DisconnectOutcome {
    pub receipt: Confirmation,
    pub state: DisconnectState,
}

fn retired_generation(scope: &str, reference: &str, fence: &str) -> Result<u64> {
    let (owner, generation) = reference
        .rsplit_once(':')
        .ok_or(OwnerConnectionError::InvalidState)?;
    let fence = fence
        .parse::<u64>()
        .map_err(|_| OwnerConnectionError::InvalidState)?;
    let generation = generation
        .parse::<u64>()
        .map_err(|_| OwnerConnectionError::InvalidState)?;
    if owner != scope || generation == 0 || generation >= fence {
        return Err(OwnerConnectionError::InvalidState);
    }
    Ok(generation)
}

/// Explicit admin disconnect. D1 first denies messaging and advances the
/// fence. Only then may the old generation attempt provider logout.
/// An immutable receipt confirms the local intent, not Telegram logout.
pub async fn disconnect_account(
    env: &Env,
    actor: &Actor,
    account_id: &str,
    request_id: &str,
    expected_version: i64,
    key: &str,
) -> Result<DisconnectOutcome> {
    require_admin(actor)?;
    if expected_version <= 0 || !(8..=120).contains(&key.len()) {
        return Err(OwnerConnectionError::InvalidInput);
    }
    let id =
        TelegramAccountId::try_new(account_id).map_err(|_| OwnerConnectionError::InvalidAccount)?;
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let digest = confirm_digest(actor, id.as_str(), expected_version);
    let existing = mutation_receipt(
        &db,
        actor,
        id.as_str(),
        key,
        &digest,
        request_id,
        Mutation::Disconnect,
    )
    .await?;
    let receipt = if let Some(receipt) = existing {
        receipt
    } else {
        let row = account_row(&db, actor, &id).await?;
        if row.version.parse::<i64>().ok() != Some(expected_version) {
            return Err(OwnerConnectionError::VersionConflict);
        }
        if !matches!(
            row.status,
            AccountStatus::Active
                | AccountStatus::SyncGap
                | AccountStatus::PendingIdentityReview
                | AccountStatus::ReauthRequired
        ) || row.key_version.is_none()
        {
            return Err(OwnerConnectionError::InvalidState);
        }
        let next = expected_version
            .checked_add(1)
            .ok_or(OwnerConnectionError::VersionConflict)?;
        let update = bind(
            &db,
            "UPDATE crm_telegram_accounts SET status='revocation_pending',\
             session_generation=session_generation+1,version=version+1,\
             updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),updated_by=?,request_id=? \
             WHERE tenant=? AND account_id=? AND version=CAST(? AS INTEGER) \
             AND status IN ('active','sync_gap','pending_identity_review','reauth_required') \
             AND session_ref IS NOT NULL AND session_generation=CAST(? AS INTEGER) \
             AND EXISTS (SELECT 1 FROM crm_users u WHERE u.tenant_id=crm_telegram_accounts.tenant \
             AND u.email=? AND u.active=1 AND u.role='admin' AND u.email NOT LIKE 'service:%') \
             AND NOT EXISTS (SELECT 1 FROM crm_telegram_mutation_receipts m \
             WHERE m.tenant=crm_telegram_accounts.tenant AND m.operation='account.disconnect' \
             AND m.idempotency_key=?)",
            &[
                JsValue::from_str(&now_nanos().to_string()),
                JsValue::from_str(&actor.identity),
                JsValue::from_str(request_id),
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(id.as_str()),
                JsValue::from_str(&expected_version.to_string()),
                JsValue::from_str(&row.generation),
                JsValue::from_str(&actor.identity),
                JsValue::from_str(key),
            ],
        )
        .map_err(|_| OwnerConnectionError::Storage)?;
        let bytes = js_sys::Uint8Array::from(hex_digest_bytes(&digest)?.as_slice());
        let receipt = bind(
            &db,
            "INSERT INTO crm_telegram_mutation_receipts \
             (tenant,operation,idempotency_key,payload_digest,resource_kind,resource_id,\
              resource_version,original_request_id,created_at) \
             SELECT tenant,'account.disconnect',?,?,'account',account_id,version,request_id,updated_at \
             FROM crm_telegram_accounts WHERE tenant=? AND account_id=? \
             AND request_id=? AND version=CAST(? AS INTEGER) AND changes()=1",
            &[
                JsValue::from_str(key),
                bytes.buffer().into(),
                JsValue::from_str(&actor.tenant),
                JsValue::from_str(id.as_str()),
                JsValue::from_str(request_id),
                JsValue::from_str(&next.to_string()),
            ],
        )
        .map_err(|_| OwnerConnectionError::Storage)?;
        let _write = db.batch(vec![update, receipt]).await;
        mutation_receipt(
            &db,
            actor,
            id.as_str(),
            key,
            &digest,
            request_id,
            Mutation::Disconnect,
        )
        .await?
        .ok_or(OwnerConnectionError::CommitUnconfirmed)?
    };
    let row = account_row(&db, actor, &id).await?;
    let state = match row.status {
        AccountStatus::Revoked => DisconnectState::Revoked,
        AccountStatus::RevocationPending
            if row.version.parse::<i64>().ok() == Some(receipt.version) =>
        {
            let scope = runtime_name(&actor.tenant, id.as_str())?;
            let generation = retired_generation(
                &scope,
                row.session_ref
                    .as_deref()
                    .ok_or(OwnerConnectionError::InvalidState)?,
                &row.generation,
            )?;
            let runtime = RuntimeClient::new(
                env,
                &actor.tenant,
                id.as_str(),
                generation,
                row.key_version.ok_or(OwnerConnectionError::InvalidState)?,
                row.session_ref.is_some(),
            )?;
            match runtime.execute(request_id, RuntimeCommand::Revoke).await {
                Ok(ControlResult::Auth {
                    progress: AuthProgress::Revoked,
                }) => {
                    let update = bind(
                        &db,
                        "UPDATE crm_telegram_accounts SET status='revoked',session_ref=NULL,\
                         session_key_version=NULL,version=version+1,\
                         updated_at=MAX(updated_at+1,CAST(? AS INTEGER)),\
                         updated_by='service:telegram-runtime',request_id=? \
                         WHERE tenant=? AND account_id=? AND status='revocation_pending' \
                         AND version=CAST(? AS INTEGER) AND session_generation=CAST(? AS INTEGER)",
                        &[
                            JsValue::from_str(&now_nanos().to_string()),
                            JsValue::from_str(request_id),
                            JsValue::from_str(&actor.tenant),
                            JsValue::from_str(id.as_str()),
                            JsValue::from_str(&receipt.version.to_string()),
                            JsValue::from_str(&row.generation),
                        ],
                    )
                    .map_err(|_| OwnerConnectionError::Storage)?;
                    let _write = update.run().await;
                    let current = account_row(&db, actor, &id).await?;
                    if current.status == AccountStatus::Revoked {
                        DisconnectState::Revoked
                    } else {
                        DisconnectState::Pending
                    }
                }
                Ok(ControlResult::Rejected {
                    code: crate::telegram_runtime_contract::FailureCode::RevocationUnconfirmed,
                    ..
                }) => DisconnectState::ProviderUnconfirmed,
                _ => DisconnectState::Pending,
            }
        }
        _ => DisconnectState::AlreadySuperseded,
    };
    Ok(DisconnectOutcome { receipt, state })
}

struct Password(Vec<u8>);

impl Drop for Password {
    fn drop(&mut self) {
        self.0.fill(0);
    }
}

/// Password bytes are cleared even when account lookup or authorization fails.
pub async fn complete_password(
    env: &Env,
    actor: &Actor,
    account_id: &str,
    request_id: &str,
    password: Vec<u8>,
) -> Result<ControlResult> {
    let mut password = Password(password);
    let account_id =
        TelegramAccountId::try_new(account_id).map_err(|_| OwnerConnectionError::InvalidAccount)?;
    let (row, runtime) = load_owner(env, actor, &account_id, OwnerOperation::Password).await?;
    let result = runtime
        .complete_owner_password(request_id, std::mem::take(&mut password.0))
        .await?;
    row.verify_result(&result)?;
    Ok(result)
}

#[derive(Debug, Clone, Deserialize)]
pub struct AccountSnapshot {
    pub account_id: String,
    pub auto_case_queue_id: Option<String>,
    pub owner_identity: String,
    pub expected_user: Option<String>,
    pub telegram_user_id: Option<String>,
    pub mode: String,
    pub assignment_kind: Option<String>,
    pub assignment_id: Option<String>,
    pub status: String,
    pub version: String,
    pub created_at: String,
    pub updated_at: String,
    pub generation: String,
    pub session_ref: Option<String>,
    pub key_version: Option<String>,
    pub lease_owner: Option<String>,
    pub lease_generation: Option<String>,
    pub lease_expires_at: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct GrantSnapshot {
    pub grant_id: String,
    pub account_id: String,
    pub subject_kind: String,
    pub subject_id: String,
    pub permission: String,
    pub status: String,
    pub version: String,
    pub created_by: String,
    pub created_at: String,
    pub updated_at: String,
}

pub async fn account_snapshot(
    env: &Env,
    actor: &Actor,
    account_id: &str,
) -> Result<AccountSnapshot> {
    account_snapshot_for_tenant(env, &actor.tenant, account_id).await
}

pub(crate) async fn account_snapshot_for_tenant(
    env: &Env,
    tenant: &str,
    account_id: &str,
) -> Result<AccountSnapshot> {
    let id =
        TelegramAccountId::try_new(account_id).map_err(|_| OwnerConnectionError::InvalidAccount)?;
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    bind(
        &db,
        "SELECT account_id,auto_case_queue_id,owner_identity,CAST(expected_telegram_user_id AS TEXT) AS expected_user,\
         CAST(telegram_user_id AS TEXT) AS telegram_user_id,mode,assignment_kind,assignment_id,\
         status,CAST(version AS TEXT) AS version,CAST(created_at AS TEXT) AS created_at,\
         CAST(updated_at AS TEXT) AS updated_at,CAST(session_generation AS TEXT) AS generation,\
         session_ref,CAST(session_key_version AS TEXT) AS key_version,lease_owner,\
         CAST(lease_generation AS TEXT) AS lease_generation,\
         CAST(lease_expires_at AS TEXT) AS lease_expires_at FROM crm_telegram_accounts \
         WHERE tenant=? AND account_id=?",
        &[JsValue::from_str(tenant), JsValue::from_str(id.as_str())],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<AccountSnapshot>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .ok_or(OwnerConnectionError::NotAuthorized)
}

pub async fn grant_snapshot(env: &Env, actor: &Actor, grant_id: &str) -> Result<GrantSnapshot> {
    let id = GrantId::try_new(grant_id).map_err(|_| OwnerConnectionError::InvalidInput)?;
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    bind(
        &db,
        "SELECT grant_id,account_id,subject_kind,subject_id,permission,status,\
         CAST(version AS TEXT) AS version,created_by,CAST(created_at AS TEXT) AS created_at,\
         CAST(updated_at AS TEXT) AS updated_at FROM crm_telegram_account_grants \
         WHERE tenant=? AND grant_id=?",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(id.as_str()),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .first::<GrantSnapshot>(None)
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .ok_or(OwnerConnectionError::NotAuthorized)
}

/// Recover immutable account/grant mutation receipts without repeating a
/// command or retaining credentials. Owner confirmation is service-written
/// but belongs to the immutable human account owner. Other mutations must
/// match the original human audit actor, not just current administration.
pub async fn recover_account_mutation(
    env: &Env,
    actor: &Actor,
    account_id: &TelegramAccountId,
    key: &str,
) -> Result<Option<Confirmation>> {
    if actor.identity.starts_with("service:") || !(8..=120).contains(&key.len()) {
        return Err(OwnerConnectionError::NotAuthorized);
    }
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let rows = bind(
        &db,
        "SELECT hex(r.payload_digest) AS digest,r.resource_id,\
         CAST(r.resource_version AS TEXT) AS resource_version,r.original_request_id \
         FROM crm_telegram_mutation_receipts r JOIN crm_telegram_accounts a \
           ON a.tenant=r.tenant AND a.account_id=? \
         JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=? AND u.active=1 \
         WHERE r.tenant=? AND r.idempotency_key=? AND (\
           (r.operation='account.confirm_connection' AND r.resource_kind='account' \
              AND r.resource_id=a.account_id AND a.owner_identity=u.email) \
           OR (u.role='admin' AND ((r.resource_kind='account' AND r.resource_id=a.account_id \
                 AND r.operation IN ('account.start_connection','account.disconnect','account.configure_intake')) \
              OR (r.resource_kind='grant' AND r.operation IN ('account.grant.set','account.grant.revoke') \
                 AND EXISTS (SELECT 1 FROM crm_telegram_account_grants g WHERE g.tenant=r.tenant \
                   AND g.grant_id=r.resource_id AND g.account_id=a.account_id))) \
              AND EXISTS (SELECT 1 FROM crm_audit au WHERE au.tenant_id=r.tenant \
                AND au.subject_id=r.resource_id AND au.request_id=r.original_request_id AND au.actor=u.email))\
         ) LIMIT 2",
        &[
            JsValue::from_str(account_id.as_str()),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(key),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<ConfirmationReceipt>()
    .map_err(|_| OwnerConnectionError::Storage)?;
    match rows.as_slice() {
        [] => Ok(None),
        [row] => Ok(Some(Confirmation {
            version: row
                .resource_version
                .parse()
                .map_err(|_| OwnerConnectionError::Storage)?,
            original_request_id: row.original_request_id.clone(),
            replayed: true,
        })),
        _ => Err(OwnerConnectionError::VersionConflict),
    }
}

/// Administration sees grants, not message content. Verify current human
/// membership in the same SQL statement that projects the grant catalog.
pub async fn list_account_grants(
    env: &Env,
    actor: &Actor,
    account_id: &TelegramAccountId,
    after: &str,
    limit: u32,
) -> Result<(Vec<GrantSnapshot>, Option<String>)> {
    require_admin(actor)?;
    if !(1..=100).contains(&limit) {
        return Err(OwnerConnectionError::InvalidInput);
    }
    if !after.is_empty() {
        GrantId::try_new(after).map_err(|_| OwnerConnectionError::InvalidInput)?;
    }
    account_snapshot(env, actor, account_id.as_str()).await?;
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let mut items = bind(
        &db,
        "SELECT g.grant_id,g.account_id,g.subject_kind,g.subject_id,g.permission,g.status,\
         CAST(g.version AS TEXT) AS version,g.created_by,CAST(g.created_at AS TEXT) AS created_at,\
         CAST(g.updated_at AS TEXT) AS updated_at FROM crm_telegram_account_grants g \
         JOIN crm_users u ON u.tenant_id=g.tenant AND u.email=? AND u.active=1 AND u.role='admin' \
         WHERE g.tenant=? AND g.account_id=? AND g.grant_id>? AND u.email NOT LIKE 'service:%' \
         ORDER BY g.grant_id LIMIT ?",
        &[
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(account_id.as_str()),
            JsValue::from_str(after),
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<GrantSnapshot>()
    .map_err(|_| OwnerConnectionError::Storage)?;
    let next = if items.len() > limit as usize {
        items.truncate(limit as usize);
        items.last().map(|item| item.grant_id.clone())
    } else {
        None
    };
    Ok((items, next))
}

pub async fn list_accessible_accounts(
    env: &Env,
    actor: &Actor,
    after: &str,
    limit: u32,
) -> Result<(Vec<AccountSnapshot>, Option<String>)> {
    if actor.identity.starts_with("service:") || !(1..=100).contains(&limit) {
        return Err(OwnerConnectionError::NotAuthorized);
    }
    let db = env.d1("DB").map_err(|_| OwnerConnectionError::Storage)?;
    let rows = bind(
        &db,
        "SELECT a.account_id,a.auto_case_queue_id,a.owner_identity,CAST(a.expected_telegram_user_id AS TEXT) AS expected_user,\
         CAST(a.telegram_user_id AS TEXT) AS telegram_user_id,a.mode,a.assignment_kind,a.assignment_id,\
         a.status,CAST(a.version AS TEXT) AS version,CAST(a.created_at AS TEXT) AS created_at,\
         CAST(a.updated_at AS TEXT) AS updated_at,CAST(a.session_generation AS TEXT) AS generation FROM crm_telegram_accounts a \
         WHERE a.tenant=? AND a.account_id>? AND ( ?='admin' OR a.owner_identity=? OR EXISTS (\
           SELECT 1 FROM crm_telegram_account_grants g \
           JOIN crm_users u ON u.tenant_id=a.tenant AND u.email=? AND u.active=1 \
           WHERE g.tenant=a.tenant AND g.account_id=a.account_id AND g.status='active' \
           AND a.status IN ('active','sync_gap') \
           AND (a.mode='shared' OR (g.subject_kind=a.assignment_kind AND g.subject_id=a.assignment_id)) \
           AND ((g.subject_kind='employee' AND g.subject_id=u.email) OR \
             (g.subject_kind='team' AND EXISTS (SELECT 1 FROM crm_access_teams tm \
               JOIN json_each(tm.state,'$.member_emails') m WHERE tm.tenant=a.tenant \
               AND tm.id=g.subject_id AND json_extract(tm.state,'$.active')=1 AND m.value=u.email)))\
         )) ORDER BY a.account_id LIMIT ?",
        &[
            JsValue::from_str(&actor.tenant),
            JsValue::from_str(after),
            JsValue::from_str(&actor.role),
            JsValue::from_str(&actor.identity),
            JsValue::from_str(&actor.identity),
            JsValue::from_f64(f64::from(limit + 1)),
        ],
    )
    .map_err(|_| OwnerConnectionError::Storage)?
    .all()
    .await
    .map_err(|_| OwnerConnectionError::Storage)?
    .results::<AccountSnapshot>()
    .map_err(|_| OwnerConnectionError::Storage)?;
    let mut items = rows;
    let next = if items.len() > limit as usize {
        items.truncate(limit as usize);
        items.last().map(|item| item.account_id.clone())
    } else {
        None
    };
    Ok((items, next))
}

pub async fn can_view_account(env: &Env, actor: &Actor, account_id: &str) -> Result<bool> {
    let account = account_snapshot(env, actor, account_id).await?;
    if actor.role == "admin" || account.owner_identity == actor.identity {
        return Ok(true);
    }
    Ok(account_access(env, actor, account_id).await?.read)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn actor(identity: &str) -> Actor {
        Actor {
            tenant: "tenant-a".into(),
            role: "admin".into(),
            identity: identity.into(),
            scope_grant_id: None,
        }
    }

    fn row(status: AccountStatus) -> AccountRow {
        AccountRow {
            owner_identity: "owner@example.test".into(),
            status,
            generation: "1".into(),
            key_version: None,
            session_ref: None,
            expected_user: Some("9007199254740993".into()),
            bound_user: None,
            version: "1".into(),
        }
    }

    #[test]
    fn disconnect_targets_the_persisted_session_only() {
        assert_eq!(retired_generation("scope", "scope:1", "2"), Ok(1));
        assert_eq!(retired_generation("scope", "scope:3", "5"), Ok(3));
        assert_eq!(
            retired_generation("scope", "scope:5", "5"),
            Err(OwnerConnectionError::InvalidState)
        );
        assert_eq!(
            retired_generation("scope", "other:1", "2"),
            Err(OwnerConnectionError::InvalidState)
        );
    }

    #[test]
    fn grant_identity_is_stable_and_actor_scoped() {
        let admin = actor("admin@example.test");
        let first = new_grant_id(&admin, "grant-key-1").unwrap();
        assert_eq!(first, new_grant_id(&admin, "grant-key-1").unwrap());
        assert_ne!(first, new_grant_id(&admin, "grant-key-2").unwrap());
        assert_ne!(
            first,
            new_grant_id(&actor("other@example.test"), "grant-key-1").unwrap()
        );
    }

    #[test]
    fn effective_rights_require_a_grant_and_an_eligible_account_state() {
        assert_eq!(
            AccountAccess::from_grant(AccountStatus::Active, GrantPermission::Reply),
            AccountAccess {
                read: true,
                reply: true,
            }
        );
        assert_eq!(
            AccountAccess::from_grant(AccountStatus::SyncGap, GrantPermission::Reply),
            AccountAccess {
                read: true,
                reply: false,
            }
        );
        assert_eq!(
            AccountAccess::from_grant(AccountStatus::Active, GrantPermission::Read),
            AccountAccess {
                read: true,
                reply: false,
            }
        );
        assert_eq!(
            AccountAccess::from_grant(AccountStatus::Revoked, GrantPermission::Reply),
            AccountAccess {
                read: false,
                reply: false,
            }
        );
    }

    #[test]
    fn only_a_human_admin_may_provision_an_account() {
        assert_eq!(require_admin(&actor("admin@example.test")), Ok(()));
        assert_eq!(
            require_admin(&actor("service:admin")),
            Err(OwnerConnectionError::NotAuthorized)
        );
        let mut viewer = actor("viewer@example.test");
        viewer.role = "viewer".into();
        assert_eq!(
            require_admin(&viewer),
            Err(OwnerConnectionError::NotAuthorized)
        );
    }

    #[test]
    fn only_the_human_owner_may_obtain_or_complete_a_challenge() {
        let account = row(AccountStatus::PendingQr);
        let owner = actor("owner@example.test");
        assert_eq!(account.authorize(&owner, OwnerOperation::Start), Ok(()));
        assert_eq!(account.authorize(&owner, OwnerOperation::Password), Ok(()));
        assert_eq!(
            account.authorize(&actor("other@example.test"), OwnerOperation::Poll),
            Err(OwnerConnectionError::NotAuthorized)
        );
        assert_eq!(
            account.authorize(&actor("service:admin"), OwnerOperation::Status),
            Err(OwnerConnectionError::NotAuthorized)
        );
    }

    #[test]
    fn active_accounts_do_not_require_a_new_password() {
        let owner = actor("owner@example.test");
        let account = row(AccountStatus::Active);
        assert_eq!(account.authorize(&owner, OwnerOperation::Start), Ok(()));
        assert_eq!(
            account.authorize(&owner, OwnerOperation::Password),
            Err(OwnerConnectionError::InvalidState)
        );
        assert_eq!(
            row(AccountStatus::Revoked).authorize(&owner, OwnerOperation::Start),
            Err(OwnerConnectionError::InvalidState)
        );
    }

    #[test]
    fn only_a_verified_expected_identity_activates_without_review() {
        let mut account = row(AccountStatus::PendingQr);
        let id = 9_007_199_254_740_993;
        assert_eq!(confirmed_status(&account, id), Ok("active"));
        account.expected_user = None;
        assert_eq!(
            confirmed_status(&account, id),
            Ok("pending_identity_review")
        );
        account.status = AccountStatus::PendingIdentityReview;
        account.bound_user = Some(id.to_string());
        assert_eq!(confirmed_status(&account, id), Ok("active"));
        assert_eq!(
            confirmed_status(&account, 42),
            Err(OwnerConnectionError::IdentityMismatch)
        );
    }

    #[test]
    fn reauth_requires_the_same_bound_identity_and_retired_session() {
        let owner = actor("owner@example.test");
        let mut account = row(AccountStatus::ReauthRequired);
        account.bound_user = account.expected_user.clone();
        account.session_ref = Some("old:1".into());
        assert_eq!(account.authorize(&owner, OwnerOperation::Start), Ok(()));
        assert_eq!(
            account.authorize(&owner, OwnerOperation::Password),
            Err(OwnerConnectionError::InvalidState)
        );
        assert_eq!(
            confirmed_status(&account, 9_007_199_254_740_993),
            Err(OwnerConnectionError::InvalidState)
        );
        account.session_ref = None;
        assert_eq!(account.authorize(&owner, OwnerOperation::Poll), Ok(()));
        assert_eq!(
            confirmed_status(&account, 9_007_199_254_740_993),
            Ok("active")
        );
        assert_eq!(
            confirmed_status(&account, 42),
            Err(OwnerConnectionError::IdentityMismatch)
        );
    }

    #[test]
    fn expected_and_bound_identity_must_match_without_js_rounding() {
        let mut account = row(AccountStatus::PendingQr);
        assert_eq!(account.verify_identity(9_007_199_254_740_993), Ok(()));
        assert_eq!(
            account.verify_identity(9_007_199_254_740_992),
            Err(OwnerConnectionError::IdentityMismatch)
        );
        account.bound_user = Some("42".into());
        assert_eq!(
            account.verify_identity(9_007_199_254_740_993),
            Err(OwnerConnectionError::IdentityMismatch)
        );
    }
}
