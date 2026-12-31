//! `momo-workd` entry point — see [`momo_workd::cli`].

use momo_workd::cli::{self, CliError, Invocation};

#[cfg(target_os = "macos")]
mod codex_login;

fn main() {
    // Private PTY entry. Reject even non-UTF-8 extras without echoing them,
    // before logging, the async runtime or any stdin protocol starts.
    #[cfg(target_os = "macos")]
    {
        let mut args = std::env::args_os().skip(1);
        if args.next().is_some_and(|arg| arg == "codex-login") {
            codex_login::run(args);
        }
    }
    run_cli();
}

#[tokio::main]
async fn run_cli() {
    tracing_subscriber::fmt()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_env("MOMO_WORKD_LOG")
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .with_writer(std::io::stderr)
        .init();

    let args: Vec<String> = std::env::args().skip(1).collect();
    let invocation = match cli::parse_args(&args) {
        Ok(invocation) => invocation,
        Err(message) => {
            eprintln!("momo-workd: {message}\n\n{}", cli::USAGE);
            std::process::exit(2);
        }
    };
    let result: Result<(), CliError> = match invocation {
        Invocation::Help => {
            println!("{}", cli::USAGE);
            Ok(())
        }
        Invocation::Version => {
            println!("momo-workd {}", env!("CARGO_PKG_VERSION"));
            Ok(())
        }
        Invocation::Register {
            config,
            dev_key_file,
            force,
            token_stdin,
            sign_stdin,
        } => {
            let token = if token_stdin {
                let mut line = String::new();
                std::io::stdin()
                    .read_line(&mut line)
                    .ok()
                    .map(|_| line.trim().to_string())
            } else {
                std::env::var(cli::REGISTER_TOKEN_ENV).ok()
            };
            let mut stdio = cli::StdioSigner;
            let signer = sign_stdin.then_some(&mut stdio as &mut dyn cli::RegistrationSigner);
            cli::register_signed(config, dev_key_file, force, token, signer)
                .await
                .map(|state| {
                    println!(
                        "{}",
                        serde_json::json!({
                            "hostId": state.host_id,
                            "ownerMemberId": state.owner_member_id,
                            "workspaceId": state.workspace_id,
                            "hostKeyFingerprint": cli::host_key_fingerprint(&state.public_key),
                        })
                    );
                })
        }
        Invocation::Forget {
            config,
            dev_key_file,
        } => cli::forget(config, dev_key_file).await,
        Invocation::ResetRoot { config } => cli::reset_root(config),
        Invocation::Run {
            config,
            dev_key_file,
            control_socket,
            dev_unsigned_peer,
        } => {
            // #5619: the control secret is the first thing read, before any
            // child exists that could inherit stdin.
            match control_socket
                .as_ref()
                .map(|_| cli::read_control_secret(std::io::stdin().lock()))
                .transpose()
            {
                Ok(secret) => {
                    cli::run(
                        config,
                        dev_key_file,
                        control_socket,
                        secret,
                        dev_unsigned_peer,
                    )
                    .await
                }
                Err(error) => Err(error),
            }
        }
    };
    if let Err(error) = result {
        eprintln!("momo-workd: {error}");
        std::process::exit(error.exit_code());
    }
}
