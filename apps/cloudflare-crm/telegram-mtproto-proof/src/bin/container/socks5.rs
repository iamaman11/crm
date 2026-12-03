use crm_telegram_mtproto_proof::is_allowed_telegram_dc;
use reqwest::Client;
use serde::{Deserialize, Serialize};
use std::{
    net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr},
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::watch,
    task::JoinSet,
};

const GATEWAY: &str = "http://crm-tcp";
const LOCAL_PROXY: &str = "127.0.0.1:1080";
const MAX_CHUNK_BYTES: usize = 64 * 1024;

#[derive(Serialize)]
struct OpenRequest {
    host: String,
    port: u16,
}

#[derive(Deserialize)]
struct OpenResponse {
    tunnel_id: String,
}

pub async fn serve(
    mut shutdown: watch::Receiver<bool>,
    ready: tokio::sync::oneshot::Sender<()>,
) -> Result<(), std::io::Error> {
    let listener = TcpListener::bind(LOCAL_PROXY).await?;
    let client = Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(Duration::from_secs(90))
        .build()
        .map_err(std::io::Error::other)?;
    let _ = ready.send(());
    let mut clients = JoinSet::new();

    loop {
        if *shutdown.borrow() {
            break;
        }
        tokio::select! {
            changed = shutdown.changed() => {
                if changed.is_err() || *shutdown.borrow() {
                    break;
                }
            }
            accepted = listener.accept() => {
                let (stream, _) = accepted?;
                clients.spawn(handle_client(stream, client.clone(), shutdown.clone()));
            }
            Some(_) = clients.join_next(), if !clients.is_empty() => {}
        }
    }

    // Give in-flight opens time to return their tunnel IDs so each client can
    // close its remote socket. Active bridges observe shutdown and close first.
    if tokio::time::timeout(Duration::from_secs(20), async {
        while clients.join_next().await.is_some() {}
    })
    .await
    .is_err()
    {
        clients.abort_all();
        while clients.join_next().await.is_some() {}
    }
    Ok(())
}

async fn wait_for_shutdown(shutdown: &mut watch::Receiver<bool>) {
    if *shutdown.borrow() {
        return;
    }
    let _ = shutdown.changed().await;
}

async fn handle_client(mut stream: TcpStream, client: Client, mut shutdown: watch::Receiver<bool>) {
    let target = tokio::select! {
        _ = wait_for_shutdown(&mut shutdown) => return,
        result = read_socks5_target(&mut stream) => match result {
            Ok(target) => target,
            Err(()) => return,
        },
    };

    // Do not cancel an in-flight open: it may already have allocated a remote
    // socket. Bound the request, then close the returned tunnel if shutting down.
    let response = client
        .post(format!("{GATEWAY}/open"))
        .json(&OpenRequest {
            host: target.ip().to_string(),
            port: target.port(),
        })
        .timeout(Duration::from_secs(15))
        .send()
        .await;
    let Ok(response) = response else {
        let _ = write_reply(&mut stream, 5).await;
        return;
    };
    if !response.status().is_success() {
        let _ = write_reply(&mut stream, 5).await;
        return;
    }
    let Ok(opened) = response.json::<OpenResponse>().await else {
        let _ = write_reply(&mut stream, 5).await;
        return;
    };
    if !valid_tunnel_id(&opened.tunnel_id) {
        let _ = write_reply(&mut stream, 5).await;
        return;
    }
    if *shutdown.borrow() {
        let _ = client
            .post(format!("{GATEWAY}/close/{}", opened.tunnel_id))
            .send()
            .await;
        return;
    }

    if write_reply(&mut stream, 0).await.is_err() {
        let _ = client
            .post(format!("{GATEWAY}/close/{}", opened.tunnel_id))
            .send()
            .await;
        return;
    }
    bridge(stream, client, opened.tunnel_id, shutdown).await;
}

async fn read_socks5_target(stream: &mut TcpStream) -> Result<SocketAddr, ()> {
    let mut greeting = [0u8; 2];
    stream.read_exact(&mut greeting).await.map_err(|_| ())?;
    if greeting[0] != 5 || greeting[1] == 0 {
        return Err(());
    }
    let mut methods = vec![0u8; usize::from(greeting[1])];
    stream.read_exact(&mut methods).await.map_err(|_| ())?;
    if !methods.contains(&0) {
        let _ = stream.write_all(&[5, 0xff]).await;
        return Err(());
    }
    stream.write_all(&[5, 0]).await.map_err(|_| ())?;

    let mut request = [0u8; 4];
    stream.read_exact(&mut request).await.map_err(|_| ())?;
    if request[0] != 5 || request[1] != 1 || request[2] != 0 {
        let _ = write_reply(stream, 7).await;
        return Err(());
    }
    let ip = match request[3] {
        1 => {
            let mut octets = [0u8; 4];
            stream.read_exact(&mut octets).await.map_err(|_| ())?;
            IpAddr::V4(Ipv4Addr::from(octets))
        }
        4 => {
            let mut octets = [0u8; 16];
            stream.read_exact(&mut octets).await.map_err(|_| ())?;
            IpAddr::V6(Ipv6Addr::from(octets))
        }
        _ => {
            let _ = write_reply(stream, 8).await;
            return Err(());
        }
    };
    let mut port = [0u8; 2];
    stream.read_exact(&mut port).await.map_err(|_| ())?;
    let port = u16::from_be_bytes(port);
    if !is_allowed_telegram_dc(ip, port) {
        let _ = write_reply(stream, 2).await;
        return Err(());
    }
    Ok(SocketAddr::new(ip, port))
}

async fn write_reply(stream: &mut TcpStream, result: u8) -> Result<(), std::io::Error> {
    stream.write_all(&[5, result, 0, 1, 0, 0, 0, 0, 0, 0]).await
}

async fn bridge(
    stream: TcpStream,
    client: Client,
    tunnel_id: String,
    mut shutdown: watch::Receiver<bool>,
) {
    let (mut client_reader, mut client_writer) = stream.into_split();
    let write_client = client.clone();
    let write_id = tunnel_id.clone();
    let mut write_task = tokio::spawn(async move {
        let mut buffer = vec![0u8; MAX_CHUNK_BYTES];
        loop {
            let read = client_reader.read(&mut buffer).await.map_err(|_| ())?;
            if read == 0 {
                return Ok::<(), ()>(());
            }
            let response = write_client
                .post(format!("{GATEWAY}/write/{write_id}"))
                .body(buffer[..read].to_vec())
                .send()
                .await
                .map_err(|_| ())?;
            if !response.status().is_success() {
                return Err(());
            }
        }
    });

    let read_client = client.clone();
    let read_id = tunnel_id.clone();
    let mut read_task = tokio::spawn(async move {
        loop {
            let response = read_client
                .get(format!("{GATEWAY}/read/{read_id}"))
                .send()
                .await
                .map_err(|_| ())?;
            if response.status() == reqwest::StatusCode::NO_CONTENT {
                continue;
            }
            if response.status() == reqwest::StatusCode::GONE
                || response.status() == reqwest::StatusCode::NOT_FOUND
            {
                return Ok::<(), ()>(());
            }
            if !response.status().is_success() {
                return Err(());
            }
            let bytes = response.bytes().await.map_err(|_| ())?;
            if !bytes.is_empty() {
                client_writer.write_all(&bytes).await.map_err(|_| ())?;
            }
        }
    });

    tokio::select! {
        _ = &mut write_task => read_task.abort(),
        _ = &mut read_task => write_task.abort(),
        _ = wait_for_shutdown(&mut shutdown) => {
            write_task.abort();
            read_task.abort();
        }
    }
    let _ = client
        .post(format!("{GATEWAY}/close/{tunnel_id}"))
        .send()
        .await;
}

fn valid_tunnel_id(value: &str) -> bool {
    value.len() == 36
        && value.bytes().enumerate().all(|(index, byte)| match index {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => byte.is_ascii_hexdigit(),
        })
}

/// Opens and immediately closes one TCP connection through the exact same
/// SOCKS5 -> internal HTTP -> account DO -> cloudflare:sockets path as Grammers.
pub async fn probe() -> Result<(), ()> {
    let mut stream = TcpStream::connect(LOCAL_PROXY).await.map_err(|_| ())?;
    stream.write_all(&[5, 1, 0]).await.map_err(|_| ())?;
    let mut method = [0u8; 2];
    stream.read_exact(&mut method).await.map_err(|_| ())?;
    if method != [5, 0] {
        return Err(());
    }
    stream
        .write_all(&[5, 1, 0, 1, 149, 154, 167, 41, 1, 187])
        .await
        .map_err(|_| ())?;
    let mut response = [0u8; 10];
    stream.read_exact(&mut response).await.map_err(|_| ())?;
    if response[0] != 5 || response[1] != 0 {
        return Err(());
    }
    Ok(())
}
