#![forbid(unsafe_code)]

//! Local, explicitly authorized operator for disposable test accounts only.
//! No HTTP, environment secrets, credential arguments or automatic sending.
#[cfg(unix)]
mod operator;

#[cfg(unix)]
fn main() -> std::process::ExitCode {
    operator::main()
}

#[cfg(not(unix))]
fn main() -> std::process::ExitCode {
    eprintln!("This bounded proof requires a trusted native Unix terminal.");
    std::process::ExitCode::FAILURE
}
