use crm_telegram_mtproto_proof::{
    AuthProgress, ProofRuntime, ProofScope, ProofStore, ProviderError, ReplyIntent, StoreError,
};
use qrcode::{QrCode, render::unicode::Dense1x2};
use std::{
    env, fmt,
    io::{self, IsTerminal, Write},
    path::PathBuf,
    process::ExitCode,
    time::Duration,
};
use zeroize::Zeroizing;

const USAGE: &str = "crm-telegram-mtproto-proof <create|restore> <private-directory> <account-id> \
<generation> <key-version> <api-id>\n\
Only disposable accounts with explicit owner/recipient consent.\n\
Secrets are prompted on the local terminal, never accepted as arguments.\n\
Commands: status, baseline, recover, wait <seconds>, inbound, reply <peer-user-id> <message-id>,\n\
outcome <random-id>, revoke, quit. No automatic resend.";

#[derive(Debug)]
enum Error {
    Arguments,
    TerminalRequired,
    TerminalIo,
    InvalidSecret,
    RandomUnavailable,
    QrRender,
    RuntimeUnavailable,
    Provider(ProviderError),
    Storage(StoreError),
}

impl fmt::Display for Error {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Provider(error) => write!(f, "provider: {error:?}"),
            Self::Storage(error) => write!(f, "storage: {error}"),
            other => write!(f, "{other:?}"),
        }
    }
}

impl From<ProviderError> for Error {
    fn from(error: ProviderError) -> Self {
        Self::Provider(error)
    }
}

impl From<StoreError> for Error {
    fn from(error: StoreError) -> Self {
        Self::Storage(error)
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Mode {
    Create,
    Restore,
}

struct Config {
    mode: Mode,
    directory: PathBuf,
    scope: ProofScope,
    api_id: i32,
}

impl Config {
    fn parse(args: &[String]) -> Result<Self, Error> {
        let [mode, directory, account, generation, key_version, api_id] = args else {
            return Err(Error::Arguments);
        };
        let mode = match mode.as_str() {
            "create" => Mode::Create,
            "restore" => Mode::Restore,
            _ => return Err(Error::Arguments),
        };
        let scope = ProofScope::new(
            account.parse().map_err(|_| Error::Arguments)?,
            generation.parse().map_err(|_| Error::Arguments)?,
            key_version.parse().map_err(|_| Error::Arguments)?,
        )?;
        let api_id = api_id.parse().map_err(|_| Error::Arguments)?;
        if api_id <= 0 || directory.is_empty() {
            return Err(Error::Arguments);
        }
        Ok(Self {
            mode,
            directory: PathBuf::from(directory),
            scope,
            api_id,
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Command {
    Status,
    Baseline,
    Recover,
    Wait(u64),
    Inbound,
    Reply(i64, i32),
    Outcome(i64),
    Revoke,
    Quit,
}

fn parse_command(line: &str) -> Result<Command, Error> {
    let words: Vec<_> = line.split_whitespace().collect();
    match words.as_slice() {
        ["status"] => Ok(Command::Status),
        ["baseline"] => Ok(Command::Baseline),
        ["recover"] => Ok(Command::Recover),
        ["inbound"] => Ok(Command::Inbound),
        ["revoke"] => Ok(Command::Revoke),
        ["quit"] => Ok(Command::Quit),
        ["wait", value] => {
            let seconds = value.parse().map_err(|_| Error::Arguments)?;
            if !(1..=300).contains(&seconds) {
                return Err(Error::Arguments);
            }
            Ok(Command::Wait(seconds))
        }
        ["reply", peer, value] => {
            let peer_id = peer.parse().map_err(|_| Error::Arguments)?;
            let message_id = value.parse().map_err(|_| Error::Arguments)?;
            if peer_id <= 0 || message_id <= 0 {
                return Err(Error::Arguments);
            }
            Ok(Command::Reply(peer_id, message_id))
        }
        ["outcome", value] => {
            let id = value.parse().map_err(|_| Error::Arguments)?;
            if id == 0 {
                return Err(Error::Arguments);
            }
            Ok(Command::Outcome(id))
        }
        _ => Err(Error::Arguments),
    }
}

fn require_terminal() -> Result<(), Error> {
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() || !io::stderr().is_terminal() {
        return Err(Error::TerminalRequired);
    }
    Ok(())
}

async fn read_secret(prompt: &'static str) -> Result<Zeroizing<String>, Error> {
    tokio::task::spawn_blocking(move || {
        rpassword::prompt_password(prompt)
            .map(Zeroizing::new)
            .map_err(|_| Error::TerminalIo)
    })
    .await
    .map_err(|_| Error::TerminalIo)?
}

async fn read_line(prompt: &'static str) -> Result<Option<String>, Error> {
    tokio::task::spawn_blocking(move || {
        eprint!("{prompt}");
        io::stderr().flush().map_err(|_| Error::TerminalIo)?;
        let mut line = String::new();
        if io::stdin()
            .read_line(&mut line)
            .map_err(|_| Error::TerminalIo)?
            == 0
        {
            return Ok(None);
        }
        Ok(Some(line))
    })
    .await
    .map_err(|_| Error::TerminalIo)?
}

fn decode_key(secret: &str) -> Result<Zeroizing<[u8; 32]>, Error> {
    if secret.len() != 64 || !secret.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(Error::InvalidSecret);
    }
    let mut key = Zeroizing::new([0; 32]);
    for (index, pair) in secret.as_bytes().chunks_exact(2).enumerate() {
        let text = std::str::from_utf8(pair).map_err(|_| Error::InvalidSecret)?;
        key[index] = u8::from_str_radix(text, 16).map_err(|_| Error::InvalidSecret)?;
    }
    Ok(key)
}

/// The ephemeral QR is displayed on an alternate terminal screen, never a
/// file, stdout log, URL or clipboard. A recorded terminal is not safe.
struct QrScreen;

impl QrScreen {
    fn show(uri: &str) -> Result<Self, Error> {
        let code = QrCode::new(uri.as_bytes()).map_err(|_| Error::QrRender)?;
        let image = Zeroizing::new(code.render::<Dense1x2>().build());
        let guard = Self;
        let mut terminal = io::stderr().lock();
        write!(
            terminal,
            "\x1b[?1049h\x1b[2J\x1b[H\x1b[30;107m{}\x1b[0m\n\
Scan only with the consenting owner\x27s official Telegram client.\n",
            image.as_str()
        )
        .map_err(|_| Error::TerminalIo)?;
        terminal.flush().map_err(|_| Error::TerminalIo)?;
        Ok(guard)
    }
}

impl Drop for QrScreen {
    fn drop(&mut self) {
        let mut terminal = io::stderr().lock();
        let _ = write!(terminal, "\x1b[0m\x1b[2J\x1b[H\x1b[?1049l");
        let _ = terminal.flush();
    }
}

async fn authorize(runtime: &mut ProofRuntime, mode: Mode) -> Result<(), Error> {
    let mut progress = match mode {
        Mode::Create => runtime.begin_qr().await?,
        Mode::Restore => runtime.resume_existing().await?,
    };
    loop {
        progress = match progress {
            AuthProgress::OwnerConfirmation(challenge) => {
                let screen = QrScreen::show(challenge.uri())?;
                drop(challenge);
                let next = runtime.next_login_progress().await;
                drop(screen);
                next?
            }
            AuthProgress::PasswordRequired { .. } => {
                let password = read_secret("Owner 2FA password (hidden): ").await?;
                let bytes = Zeroizing::new(password.as_bytes().to_vec());
                drop(password);
                runtime.complete_owner_password(bytes).await?
            }
            AuthProgress::Verified { telegram_user_id } => {
                println!("Verified account: {telegram_user_id}");
                return Ok(());
            }
        };
    }
}

fn random_id() -> Result<i64, Error> {
    let mut bytes = [0; 8];
    getrandom::fill(&mut bytes).map_err(|_| Error::RandomUnavailable)?;
    let id = i64::from_ne_bytes(bytes);
    if id == 0 {
        return Err(Error::RandomUnavailable);
    }
    Ok(id)
}

async fn reply(
    runtime: &mut ProofRuntime,
    peer_user_id: i64,
    message_id: i32,
) -> Result<(), Error> {
    let text = read_secret("Test reply text (hidden): ").await?;
    let intent = ReplyIntent::new(peer_user_id, message_id, random_id()?, text)?;
    println!(
        "Intent: peer={} inbound={} random_id={}",
        intent.peer_user_id(),
        intent.inbound_message_id(),
        intent.random_id()
    );
    let confirmation = read_line("Type SEND to confirm one reply: ").await?;
    if confirmation.as_deref().map(str::trim) == Some("SEND") {
        println!("Send outcome: {:?}", runtime.send_reply(intent).await?);
    } else {
        println!("Cancelled before send.");
    }
    Ok(())
}

enum ExitAction {
    Shutdown,
    Revoke,
}

async fn commands(runtime: &mut ProofRuntime) -> Result<ExitAction, Error> {
    loop {
        let Some(line) = read_line("proof> ").await? else {
            return Ok(ExitAction::Shutdown);
        };
        let command = match parse_command(&line) {
            Ok(command) => command,
            Err(error) => {
                eprintln!("{error}");
                continue;
            }
        };
        let result: Result<(), Error> = match command {
            Command::Quit => return Ok(ExitAction::Shutdown),
            Command::Revoke => {
                let confirmation = read_line("Type REVOKE to end this session: ").await?;
                if confirmation.as_deref().map(str::trim) == Some("REVOKE") {
                    return Ok(ExitAction::Revoke);
                }
                Ok(())
            }
            Command::Status => {
                println!("{:#?}", runtime.diagnostics());
                Ok(())
            }
            Command::Baseline => runtime.initialize_recovery().await.map_err(Error::from),
            Command::Recover => runtime
                .recover_once()
                .await
                .map(|outcome| println!("{outcome:?}"))
                .map_err(Error::from),
            Command::Wait(seconds) => runtime
                .wait_for_updates(Duration::from_secs(seconds))
                .await
                .map(|outcome| println!("{outcome:?}"))
                .map_err(Error::from),
            Command::Inbound => runtime
                .inbound_messages()
                .map(|messages| println!("{messages:?}"))
                .map_err(Error::from),
            Command::Outcome(id) => runtime
                .outcome(id)
                .map(|outcome| println!("{outcome:?}"))
                .map_err(Error::from),
            Command::Reply(peer_user_id, message_id) => {
                reply(runtime, peer_user_id, message_id).await
            }
        };
        if let Err(error) = result {
            eprintln!("{error}");
        }
    }
}

async fn run(config: Config) -> Result<(), Error> {
    require_terminal()?;
    eprintln!("Use only an unrecorded private terminal and consenting disposable test accounts.");
    if read_line("Type CONSENT to confirm this test scope: ")
        .await?
        .as_deref()
        .map(str::trim)
        != Some("CONSENT")
    {
        return Ok(());
    }
    let secret = read_secret("Store key (64 hex characters, hidden): ").await?;
    let key = decode_key(&secret)?;
    drop(secret);
    let api_hash = read_secret("Telegram application API hash (hidden): ").await?;
    if api_hash.len() != 32 || !api_hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return Err(Error::InvalidSecret);
    }
    let store = match config.mode {
        Mode::Create => ProofStore::create(&config.directory, config.scope, key)?,
        Mode::Restore => ProofStore::restore(&config.directory, config.scope, key)?,
    };
    let mut runtime = ProofRuntime::start(store, config.api_id, api_hash)?;
    let result = match authorize(&mut runtime, config.mode).await {
        Ok(()) => commands(&mut runtime).await,
        Err(error) => Err(error),
    };
    match result {
        Ok(ExitAction::Revoke) => runtime.revoke().await.map_err(Error::from),
        Ok(ExitAction::Shutdown) => runtime.shutdown().await.map_err(Error::from),
        Err(error) => {
            if let Err(shutdown) = runtime.shutdown().await {
                eprintln!("Shutdown: {shutdown:?}");
            }
            Err(error)
        }
    }
}

pub(super) fn main() -> ExitCode {
    let args: Result<Vec<_>, _> = env::args_os()
        .skip(1)
        .map(|arg| arg.into_string())
        .collect();
    let Ok(args) = args else {
        eprintln!("{USAGE}");
        return ExitCode::FAILURE;
    };
    if args.as_slice() == ["--help"] {
        println!("{USAGE}");
        return ExitCode::SUCCESS;
    }
    let result = Config::parse(&args).and_then(|config| {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .map_err(|_| Error::RuntimeUnavailable)?;
        runtime.block_on(run(config))
    });
    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(error) => {
            eprintln!("{error}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn operator_commands_do_not_accept_raw_text_or_arbitrary_peers() {
        assert_eq!(
            parse_command("reply 20 17").unwrap(),
            Command::Reply(20, 17)
        );
        assert_eq!(parse_command("wait 300").unwrap(), Command::Wait(300));
        assert!(parse_command("reply 17").is_err());
        assert!(parse_command("reply 20 17 body").is_err());
        assert!(parse_command("reply 0 17").is_err());
        assert!(parse_command("reply 20 0").is_err());
        assert!(parse_command("wait 301").is_err());
        assert!(parse_command("send 20 17").is_err());
        assert!(parse_command("outcome 0").is_err());
    }

    #[test]
    fn key_decode_requires_exact_hex_and_uses_zeroizing_storage() {
        let key = decode_key(&"aB".repeat(32)).unwrap();
        assert_eq!(*key, [0xab; 32]);
        assert!(decode_key(&"ab".repeat(31)).is_err());
        assert!(decode_key(&"zz".repeat(32)).is_err());
    }
}
