#![forbid(unsafe_code)]

//! Isolated Cloudflare Container probe. No Telegram credentials, session
//! authorization, message reads or sends are available in this binary.
use axum::{
    Json, Router,
    http::StatusCode,
    routing::{get, post},
};
use crm_telegram_mtproto_proof::{R2ProbeStatus, R2SnapshotStore};
use serde::Serialize;
use std::{net::SocketAddr, time::Duration};
use tokio::{net::TcpStream, time::timeout};

#[derive(Serialize)]
struct Health {
    status: &'static str,
    component: &'static str,
    version: &'static str,
}

#[derive(Serialize)]
struct TcpProbe {
    endpoint: &'static str,
    reachable: bool,
}

async fn health() -> Json<Health> {
    Json(Health {
        status: "ready",
        component: "crm-telegram-container",
        version: env!("CARGO_PKG_VERSION"),
    })
}

async fn r2_probe() -> Result<Json<R2ProbeStatus>, StatusCode> {
    R2SnapshotStore::probe_round_trip()
        .await
        .map(Json)
        .map_err(|_| StatusCode::BAD_GATEWAY)
}

async fn tcp_probe() -> Json<Vec<TcpProbe>> {
    let endpoints = ["149.154.167.50:443", "149.154.167.51:443"];
    let mut results = Vec::with_capacity(endpoints.len());
    for endpoint in endpoints {
        let reachable = match timeout(Duration::from_secs(4), TcpStream::connect(endpoint)).await {
            Ok(Ok(stream)) => {
                drop(stream);
                true
            }
            _ => false,
        };
        results.push(TcpProbe {
            endpoint,
            reachable,
        });
    }
    Json(results)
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
        .route("/telegram-tcp-probe", get(tcp_probe));
    let address = SocketAddr::from(([0, 0, 0, 0], 8080));
    let Ok(listener) = tokio::net::TcpListener::bind(address).await else {
        std::process::exit(1);
    };
    if axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .is_err()
    {
        std::process::exit(1);
    }
}
