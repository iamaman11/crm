#![forbid(unsafe_code)]

//! Cloudflare Container host for the account-scoped MTProto runtime.
//! Telegram TCP is reachable only through the local SOCKS5 adapter and the
//! allowlisted Cloudflare Durable Object gateway.

#[path = "container/control.rs"]
mod control;
#[path = "container/socks5.rs"]
mod socks5;

use axum::{
    Json, Router,
    extract::State,
    http::StatusCode,
    routing::{get, post},
};
use crm_telegram_mtproto_proof::{
    AuthState, ProofRuntime, ProofScope, ProofStore, ProviderError, R2ProbeStatus, R2SnapshotStore,
    SendReadiness, UpdateSignal,
};
use serde::Serialize;
use std::{net::SocketAddr, sync::Arc};
use tokio::sync::Mutex;
use zeroize::Zeroizing;

#[derive(Clone)]
struct AppState {
    runtime: Option<Arc<Mutex<ProofRuntime>>>,
}

#[derive(Serialize)]
struct Health {
    status: &'static str,
    component: &'static str,
    version: &'static str,
    internet_enabled: bool,
    egress: &'static str,
    mtproto_runtime: &'static str,
}

#[derive(Serialize)]
struct RuntimeStatus {
    status: &'static str,
    telegram_user_id: Option<i64>,
    generation: u64,
    key_version: u32,
    auth_phase: &'static str,
    runner_alive: bool,
    send_ready: bool,
}

#[derive(Serialize)]
struct EgressProbe {
    allowlisted_dc_tcp: bool,
}

fn auth_phase_name(phase: AuthState) -> &'static str {
    match phase {
        AuthState::New => "new",
        AuthState::Waiting { .. } => "waiting",
        AuthState::PasswordRequired { .. } => "password_required",
        AuthState::Verified => "verified",
        AuthState::Failed => "failed",
        AuthState::ReauthRequired => "reauth_required",
        AuthState::Revoked => "revoked",
    }
}

async fn health(State(state): State<AppState>) -> Json<Health> {
    let mtproto_runtime = if let Some(runtime) = state.runtime {
        match runtime.try_lock() {
            Ok(runtime) if runtime.diagnostics().runner_alive => "ready",
            Ok(_) => "failed",
            Err(_) => "busy",
        }
    } else {
        "disabled"
    };
    Json(Health {
        status: "ready",
        component: "crm-telegram-container",
        version: env!("CARGO_PKG_VERSION"),
        internet_enabled: false,
        egress: "cloudflare-do-telegram-dc-allowlist",
        mtproto_runtime,
    })
}

async fn runtime_status(State(state): State<AppState>) -> Result<Json<RuntimeStatus>, StatusCode> {
    let runtime = state.runtime.ok_or(StatusCode::NOT_FOUND)?;
    let diagnostics = runtime.lock().await.diagnostics();
    if !diagnostics.runner_alive {
        return Err(StatusCode::BAD_GATEWAY);
    }
    Ok(Json(RuntimeStatus {
        status: "ready",
        telegram_user_id: diagnostics.telegram_user_id,
        generation: diagnostics.generation,
        key_version: diagnostics.key_version,
        auth_phase: auth_phase_name(diagnostics.auth),
        runner_alive: diagnostics.runner_alive,
        send_ready: diagnostics.send == SendReadiness::Ready,
    }))
}

async fn r2_probe() -> Result<Json<R2ProbeStatus>, StatusCode> {
    R2SnapshotStore::probe_round_trip()
        .await
        .map(Json)
        .map_err(|_| StatusCode::BAD_GATEWAY)
}

async fn telegram_egress_probe() -> Result<Json<EgressProbe>, StatusCode> {
    socks5::probe()
        .await
        .map(|()| {
            Json(EgressProbe {
                allowlisted_dc_tcp: true,
            })
        })
        .map_err(|_| StatusCode::BAD_GATEWAY)
}

fn env_text(name: &str) -> Result<Zeroizing<String>, ()> {
    let value = Zeroizing::new(std::env::var(name).map_err(|_| ())?);
    if value.is_empty() || value.len() > 256 {
        return Err(());
    }
    Ok(value)
}

fn hex_nibble(byte: u8) -> Option<u8> {
    match byte {
        b'0'..=b'9' => Some(byte - b'0'),
        b'a'..=b'f' => Some(byte - b'a' + 10),
        b'A'..=b'F' => Some(byte - b'A' + 10),
        _ => None,
    }
}

fn decode_hex<const N: usize>(name: &str) -> Result<Zeroizing<[u8; N]>, ()> {
    let value = env_text(name)?;
    if value.len() != N * 2 {
        return Err(());
    }
    let mut decoded = Zeroizing::new([0u8; N]);
    for (index, pair) in value.as_bytes().chunks_exact(2).enumerate() {
        let high = hex_nibble(pair[0]).ok_or(())?;
        let low = hex_nibble(pair[1]).ok_or(())?;
        decoded[index] = (high << 4) | low;
    }
    Ok(decoded)
}

fn validate_session_presence(required: bool, exists: bool) -> Result<(), ()> {
    if required && !exists { Err(()) } else { Ok(()) }
}

async fn start_account_runtime() -> Result<ProofRuntime, ()> {
    let started_at = std::time::Instant::now();
    let session_required = match std::env::var("CRM_TELEGRAM_SESSION_REQUIRED").as_deref() {
        Ok("true") => true,
        Ok("false") => false,
        _ => return Err(()),
    };
    let scope_id = *decode_hex::<32>("CRM_TELEGRAM_SCOPE_ID")?;
    let generation = env_text("CRM_TELEGRAM_GENERATION")?
        .parse::<u64>()
        .map_err(|_| ())?;
    let key_version = env_text("CRM_TELEGRAM_KEY_VERSION")?
        .parse::<u32>()
        .map_err(|_| ())?;
    let api_id = env_text("CRM_TELEGRAM_API_ID")?
        .parse::<i32>()
        .map_err(|_| ())?;
    let api_hash = env_text("CRM_TELEGRAM_API_HASH")?;
    if generation == 0
        || key_version == 0
        || api_id <= 0
        || api_hash.len() != 32
        || !api_hash.bytes().all(|byte| byte.is_ascii_hexdigit())
    {
        return Err(());
    }

    let scope = ProofScope::for_crm_scope(scope_id, generation, key_version).map_err(|_| ())?;
    let key = decode_hex::<32>("CRM_TELEGRAM_SESSION_KEY")?;
    let remote = R2SnapshotStore::session().map_err(|_| ())?;
    let storage_started = std::time::Instant::now();
    let exists = remote.load().await.map_err(|_| ())?.is_some();
    validate_session_presence(session_required, exists)?;
    let store = if exists {
        ProofStore::restore_r2(scope, key, remote)
            .await
            .map_err(|_| ())?
    } else {
        ProofStore::create_r2(scope, key, remote)
            .await
            .map_err(|_| ())?
    };
    let storage_ms = storage_started.elapsed().as_millis();
    let mtproto_started = std::time::Instant::now();
    let mut runtime = ProofRuntime::start(store, api_id, api_hash).map_err(|_| ())?;
    if exists {
        match runtime.resume_existing().await {
            Ok(_) | Err(ProviderError::ReauthRequired) => {}
            Err(_) => return Err(()),
        }
    }
    eprintln!(
        "CRM_TELEGRAM_RUNTIME_READY restored={} storage_ms={} mtproto_ms={} total_ms={}",
        exists,
        storage_ms,
        mtproto_started.elapsed().as_millis(),
        started_at.elapsed().as_millis()
    );
    Ok(runtime)
}

/// Wake the owning Durable Object with metadata only. The update batches
/// remain in the native runtime and D1 still owns the durable ACK.
async fn forward_update_wakes(mut updates: UpdateSignal) {
    let Ok(client) = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(std::time::Duration::from_secs(15))
        .build()
    else {
        eprintln!("crm-telegram-container update wake client unavailable");
        return;
    };
    while updates.changed().await.is_ok() {
        match client.post("http://crm-updates/wake").send().await {
            Ok(response) if response.status() == StatusCode::NO_CONTENT => {}
            _ => eprintln!("crm-telegram-container update wake unconfirmed"),
        }
        // The next native event or the existing recovery Cron catches up
        // after failure; no provider update or cursor is acknowledged here.
    }
}

async fn shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        let Ok(mut terminate) = signal(SignalKind::terminate()) else {
            return;
        };
        tokio::select! { _ = tokio::signal::ctrl_c() => {}, _ = terminate.recv() => {} }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}

#[tokio::main]
async fn main() {
    // The local SOCKS5 listener must be live before restoring an authorized
    // session: resume_existing performs get_me through this exact egress path.
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let (proxy_ready_tx, proxy_ready_rx) = tokio::sync::oneshot::channel();
    let mut proxy = tokio::spawn(socks5::serve(shutdown_rx, proxy_ready_tx));
    if proxy_ready_rx.await.is_err() {
        eprintln!("crm-telegram-container SOCKS5 listener failed to start");
        std::process::exit(1);
    }

    let mode = std::env::var("CRM_TELEGRAM_RUNTIME_MODE");
    let runtime = match mode {
        Ok(mode) if mode == "account" => match start_account_runtime().await {
            Ok(runtime) => Some(Arc::new(Mutex::new(runtime))),
            Err(()) => {
                eprintln!("crm-telegram-container account runtime bootstrap failed");
                std::process::exit(1);
            }
        },
        Ok(mode) if mode == "smoke" => None,
        Err(std::env::VarError::NotPresent) => None,
        _ => {
            eprintln!("crm-telegram-container runtime mode is invalid");
            std::process::exit(1);
        }
    };
    let wake_task = if let Some(runtime) = &runtime {
        let signal = runtime.lock().await.subscribe_updates();
        Some(tokio::spawn(forward_update_wakes(signal)))
    } else {
        None
    };
    let state = AppState { runtime };
    let app = Router::new()
        .route("/health", get(health))
        .route("/internal/mtproto/status", get(runtime_status))
        .route(
            crm_telegram_mtproto_proof::runtime_contract::CONTROL_PATH,
            post(control::execute),
        )
        .route(
            crm_telegram_mtproto_proof::runtime_contract::TWO_FACTOR_PATH,
            post(control::complete_password),
        )
        .layer(axum::extract::DefaultBodyLimit::max(20_000))
        .route("/r2-probe", post(r2_probe))
        .route("/telegram-egress-probe", get(telegram_egress_probe))
        .with_state(state);
    let address = SocketAddr::from(([0, 0, 0, 0], 8080));
    let Ok(listener) = tokio::net::TcpListener::bind(address).await else {
        let _ = shutdown_tx.send(true);
        std::process::exit(1);
    };
    tokio::select! {
        result = axum::serve(listener, app).with_graceful_shutdown(shutdown_signal()) => {
            let result: Result<(), std::io::Error> = result;
            if let Some(task) = wake_task {
                task.abort();
            }
            let _ = shutdown_tx.send(true);
            if let Err(error) = result {
                eprintln!("crm-telegram-container HTTP server failed: {error}");
                std::process::exit(1);
            }
            match proxy.await {
                Ok(Ok(())) => {}
                Ok(Err(error)) => {
                    eprintln!("crm-telegram-container SOCKS5 shutdown failed: {error}");
                    std::process::exit(1);
                }
                Err(error) => {
                    eprintln!("crm-telegram-container SOCKS5 task failed: {error}");
                    std::process::exit(1);
                }
            }
        }
        result = &mut proxy => {
            match result {
                Ok(Ok(())) => {
                    eprintln!("crm-telegram-container SOCKS5 server stopped unexpectedly");
                }
                Ok(Err(error)) => {
                    eprintln!("crm-telegram-container SOCKS5 server failed: {error}");
                }
                Err(error) => {
                    eprintln!("crm-telegram-container SOCKS5 task failed: {error}");
                }
            }
            std::process::exit(1);
        }
    }
}

#[cfg(test)]
mod session_presence_tests {
    use super::validate_session_presence;

    #[test]
    fn a_recorded_session_is_never_replaced_when_r2_is_missing() {
        assert!(validate_session_presence(true, false).is_err());
        assert!(validate_session_presence(true, true).is_ok());
        assert!(validate_session_presence(false, false).is_ok());
        assert!(validate_session_presence(false, true).is_ok());
    }
}
