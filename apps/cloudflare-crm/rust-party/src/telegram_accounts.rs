//! Account-owner boundary for the existing CRM Communications records.
//! No public route, new policy store or caller-supplied tenant.
use super::{access::Actor, bind, telegram_runtime::RuntimeClient};
use crate::telegram_runtime::RuntimeClientError;
use crate::telegram_runtime_contract::{AuthProgress, ControlResult, RuntimeCommand};
use crm_communications::{AccountStatus, TelegramAccountId, TelegramUserId};
use serde::Deserialize;
use wasm_bindgen::JsValue;
use worker::Env;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum OwnerConnectionError {
    NotAuthorized,
    InvalidAccount,
    InvalidState,
    Storage,
    IdentityMismatch,
    Runtime(RuntimeClientError),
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
}

#[derive(Deserialize)]
struct AccountRow {
    owner_identity: String,
    status: AccountStatus,
    generation: String,
    key_version: Option<u32>,
    expected_user: Option<String>,
    bound_user: Option<String>,
}

impl AccountRow {
    fn authorize(&self, actor: &Actor, operation: OwnerOperation) -> Result<()> {
        if actor.identity.starts_with("service:") || actor.identity != self.owner_identity {
            return Err(OwnerConnectionError::NotAuthorized);
        }
        let allowed = match operation {
            OwnerOperation::Start => {
                matches!(self.status, AccountStatus::PendingQr | AccountStatus::Active)
            }
            OwnerOperation::Poll | OwnerOperation::Password => {
                self.status == AccountStatus::PendingQr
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
        for expected in [&self.expected_user, &self.bound_user].into_iter().flatten() {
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
    // Cast int64 identifiers to text before crossing the D1/JS boundary.
    // The tenant and owner are always derived from verified Access identity.
    let row = bind(
        &db,
        "SELECT owner_identity,status,CAST(session_generation AS TEXT) AS generation,\
         session_key_version AS key_version,\
         CAST(expected_telegram_user_id AS TEXT) AS expected_user,\
         CAST(telegram_user_id AS TEXT) AS bound_user FROM crm_telegram_accounts \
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
    .ok_or(OwnerConnectionError::NotAuthorized)?;
    row.authorize(actor, operation)?;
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
    )?;
    Ok((row, runtime))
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
    let account_id = TelegramAccountId::try_new(account_id)
        .map_err(|_| OwnerConnectionError::InvalidAccount)?;
    let (operation, command) = match operation {
        OwnerRead::Start => (OwnerOperation::Start, RuntimeCommand::StartQr),
        OwnerRead::Poll => (OwnerOperation::Poll, RuntimeCommand::PollQr),
        OwnerRead::Status => (OwnerOperation::Status, RuntimeCommand::Status),
    };
    let (row, runtime) = load_owner(env, actor, &account_id, operation).await?;
    let result = runtime.execute(request_id, command).await?;
    row.verify_result(&result)?;
    Ok(result)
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
    let account_id = TelegramAccountId::try_new(account_id)
        .map_err(|_| OwnerConnectionError::InvalidAccount)?;
    let (row, runtime) = load_owner(env, actor, &account_id, OwnerOperation::Password).await?;
    let result = runtime
        .complete_owner_password(request_id, std::mem::take(&mut password.0))
        .await?;
    row.verify_result(&result)?;
    Ok(result)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn actor(identity: &str) -> Actor {
        Actor {
            tenant: "tenant-a".into(),
            role: "admin".into(),
            identity: identity.into(),
        }
    }

    fn row(status: AccountStatus) -> AccountRow {
        AccountRow {
            owner_identity: "owner@example.test".into(),
            status,
            generation: "1".into(),
            key_version: None,
            expected_user: Some("9007199254740993".into()),
            bound_user: None,
        }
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
