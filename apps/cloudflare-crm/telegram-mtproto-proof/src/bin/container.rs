#![forbid(unsafe_code)]

//! Isolated Cloudflare Container probe. Telegram TCP is reachable only through
//! the local SOCKS5 adapter and the allowlisted Cloudflare Durable Object gateway.
#[path = "container/socks5.rs"]
mod socks5;

use axum::{
    Json, Router,
    http::StatusCode,
    routing::{get, post},
};
use crm_telegram_mtproto_proof::{R2ProbeStatus, R2SnapshotStore};
use serde::Serialize;
use std::net::SocketAddr;

#[derive(Serialize)]
struct Health {
    status: &'static str,
    component: &'static str,
    version: &'static str,
    internet_enabled: bool,
    egress: &'static str,
}

#[derive(Serialize)]
struct EgressProbe {
    allowlisted_dc_tcp: bool,
}

async fn health() -> Json<Health> {
    Json(Health {
        status: "ready",
        component: "crm-telegram-container",
        version: env!("CARGO_PKG_VERSION"),
        internet_enabled: false,
        egress: "cloudflare-do-telegram-dc-allowlist",
    })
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
    let app = Router::new()
        .route("/health", get(health))
        .route("/r2-probe", post(r2_probe))
        .route("/telegram-egress-probe", get(telegram_egress_probe));
    let address = SocketAddr::from(([0, 0, 0, 0], 8080));
    let Ok(listener) = tokio::net::TcpListener::bind(address).await else {
        std::process::exit(1);
    };
    let (shutdown_tx, shutdown_rx) = tokio::sync::watch::channel(false);
    let mut proxy = tokio::spawn(socks5::serve(shutdown_rx));
    tokio::select! {
        result = axum::serve(listener, app).with_graceful_shutdown(shutdown_signal()) => {
            let result: Result<(), std::io::Error> = result;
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
