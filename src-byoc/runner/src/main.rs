use std::{
    io::{self, IsTerminal, Write},
    process::ExitCode,
};

use clap::{CommandFactory, Parser};
use factory_runner::{
    cli::{
        Cli, Command, ConfigAction, ConfigShowOutput, ServiceAction, build_settings_patch,
        build_status_output, execute_unpair, has_desktop_environment, render_service_status,
        render_status, should_auto_open_ui,
    },
    control::ControlClient,
    daemon, doctor,
    keystore::KeyStore,
    link_client::pair_with_gateway,
    pairing::PairingState,
    paths,
    service::ServiceController,
    settings::{Settings, SettingsPatch},
    ticket::PairingTicket,
    ui::{self, UiError, UiOptions},
};
use tokio::sync::watch;
use zeroize::Zeroizing;

fn main() -> ExitCode {
    let cli = Cli::parse();
    let command = match cli.command {
        Some(command) => command,
        None => {
            if should_auto_open_ui(io::stdout().is_terminal(), has_desktop_environment()) {
                Command::Ui {
                    port: 0,
                    no_open: false,
                }
            } else {
                let help = Cli::command().render_help();
                eprintln!("{help}");
                return ExitCode::from(2);
            }
        }
    };

    let runtime = match tokio::runtime::Runtime::new() {
        Ok(runtime) => runtime,
        Err(error) => {
            eprintln!("error: could not start tokio: {error}");
            return ExitCode::FAILURE;
        }
    };

    runtime.block_on(dispatch(command))
}

async fn dispatch(command: Command) -> ExitCode {
    match command {
        Command::Doctor { build, json } => run_doctor(build, json).await,
        Command::Config { action } => run_config(action).await,
        Command::Pair {
            ticket,
            ticket_stdin,
            name,
            json,
        } => run_pair(ticket, ticket_stdin, name, json).await,
        Command::Unpair { json } => run_unpair(json).await,
        Command::Status { json } => run_status(json).await,
        Command::Run { data_dir } => run_daemon_cmd(data_dir).await,
        Command::Service { action } => run_service(action).await,
        Command::Ui { port, no_open } => run_ui(port, no_open).await,
    }
}

async fn run_doctor(build: bool, json: bool) -> ExitCode {
    let report = doctor::run(build).await;
    if json {
        let text = serde_json::to_string_pretty(&report).expect("a report is plain data");
        println!("{text}");
    } else {
        print!("{}", report.render());
    }
    ExitCode::from(u8::try_from(report.exit_code()).unwrap_or(1))
}

async fn run_config(action: ConfigAction) -> ExitCode {
    let data_dir = match paths::data_dir() {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };

    match action {
        ConfigAction::Show { json } => {
            let settings = match Settings::load(&data_dir) {
                Ok(settings) => settings,
                Err(err) => {
                    eprintln!("error: {err}");
                    return ExitCode::FAILURE;
                }
            };
            let output = ConfigShowOutput::from_settings(&data_dir, settings);
            if json {
                let text = serde_json::to_string_pretty(&output).expect("config is plain data");
                println!("{text}");
            } else {
                print!("{}", output.render());
            }
            ExitCode::SUCCESS
        }
        ConfigAction::Set {
            capacity,
            cpus_per_session,
            memory_gib_per_session,
            mount_paths,
            json,
        } => {
            let patch = build_settings_patch(
                capacity,
                cpus_per_session,
                memory_gib_per_session,
                mount_paths,
            );
            if patch == SettingsPatch::default() {
                eprintln!(
                    "error: specify at least one setting to update (--capacity, --cpus-per-session, --memory-gib-per-session, or --mount-paths)"
                );
                return ExitCode::from(2);
            }

            let next = match Settings::update(&data_dir, patch) {
                Ok(next) => next,
                Err(err) => {
                    eprintln!("error: {err}");
                    return ExitCode::FAILURE;
                }
            };

            let reloaded = ControlClient::notify_reload(&data_dir).await;
            if json {
                let payload = serde_json::json!({
                    "path": Settings::path(&data_dir).display().to_string(),
                    "settings": next,
                    "reloaded": reloaded,
                });
                let text = serde_json::to_string_pretty(&payload).expect("settings JSON");
                println!("{text}");
            } else {
                let output = ConfigShowOutput::from_settings(&data_dir, next);
                print!("{}", output.render());
                if reloaded {
                    println!("Notified running daemon to reload settings.");
                }
            }
            ExitCode::SUCCESS
        }
        ConfigAction::Reset { json } => {
            if let Err(err) = Settings::reset(&data_dir) {
                eprintln!("error: {err}");
                return ExitCode::FAILURE;
            }
            let reloaded = ControlClient::notify_reload(&data_dir).await;
            if json {
                let payload = serde_json::json!({
                    "path": Settings::path(&data_dir).display().to_string(),
                    "settings": Settings::default(),
                    "reloaded": reloaded,
                });
                let text = serde_json::to_string_pretty(&payload).expect("reset JSON");
                println!("{text}");
            } else {
                println!("Reset settings to defaults.");
                if reloaded {
                    println!("Notified running daemon to reload settings.");
                }
            }
            ExitCode::SUCCESS
        }
    }
}

async fn run_pair(
    ticket: Option<String>,
    ticket_stdin: bool,
    name: Option<String>,
    json: bool,
) -> ExitCode {
    let ticket = match resolve_pair_ticket(ticket, ticket_stdin) {
        Ok(ticket) => ticket,
        Err((code, msg)) => {
            eprintln!("error: {msg}");
            return code;
        }
    };
    let data_dir = match paths::data_dir() {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };
    let key_store = KeyStore::system(&data_dir);

    match pair_with_gateway(&data_dir, &key_store, ticket.as_str(), name).await {
        Ok(record) => {
            let reloaded = ControlClient::notify_reload(&data_dir).await;
            if json {
                let payload = serde_json::json!({
                    "pairing": record,
                    "reloaded": reloaded,
                });
                let text = serde_json::to_string_pretty(&payload).expect("pairing JSON");
                println!("{text}");
            } else {
                let state = match record.state {
                    PairingState::PendingClaim => "pending claim reconciliation",
                    PairingState::NeedsCopilot => "waiting for Copilot approval",
                    PairingState::Paired => "paired",
                };
                println!(
                    "Paired runner '{}' ({}) with '{}' ({state}).",
                    record.runner_name, record.runner_id, record.instance_name
                );
                if reloaded {
                    println!("Notified running daemon to connect.");
                } else {
                    println!(
                        "Start the runner with `factory-runner run` or install the background service with `factory-runner service install`."
                    );
                }
            }
            ExitCode::SUCCESS
        }
        Err(err) => {
            if matches!(
                err,
                factory_runner::link_client::LinkClientError::UncertainClaim(_)
            ) {
                let _ = ControlClient::notify_reload(&data_dir).await;
            }
            let mut message = err.to_string();
            let raw_ticket = ticket.trim();
            if !raw_ticket.is_empty() && message.contains(raw_ticket) {
                message = "pairing failed".to_owned();
            } else if let Ok(parsed) = PairingTicket::parse(raw_ticket)
                && !parsed.secret.is_empty()
                && message.contains(parsed.secret.as_str())
            {
                message = "pairing failed".to_owned();
            }
            eprintln!("error: {message}");
            ExitCode::FAILURE
        }
    }
}

fn resolve_pair_ticket(
    ticket: Option<String>,
    ticket_stdin: bool,
) -> Result<Zeroizing<String>, (ExitCode, String)> {
    use std::io::{BufRead, Write};

    match (ticket, ticket_stdin) {
        (Some(arg), true) if arg != "-" => Err((
            ExitCode::from(2),
            "cannot combine a positional pairing ticket with --ticket-stdin".to_owned(),
        )),
        (Some(arg), false) if arg != "-" => Ok(Zeroizing::new(arg)),
        _ => {
            let stdin = io::stdin();
            if stdin.is_terminal() {
                let mut stderr = io::stderr();
                let _ = write!(
                    stderr,
                    "Pairing ticket (tip: pipe with --ticket-stdin to avoid terminal echo): "
                );
                let _ = stderr.flush();
                let mut line = Zeroizing::new(String::new());
                stdin
                    .lock()
                    .read_line(&mut line)
                    .map_err(|err| (ExitCode::FAILURE, format!("could not read stdin: {err}")))?;
                let trimmed = line.trim();
                if trimmed.is_empty() {
                    return Err((
                        ExitCode::from(2),
                        "no pairing ticket provided on stdin".to_owned(),
                    ));
                }
                Ok(Zeroizing::new(trimmed.to_owned()))
            } else {
                let mut handle = stdin.lock();
                factory_runner::cli::read_ticket_from_reader(&mut handle)
                    .map_err(|msg| (ExitCode::from(2), msg))
            }
        }
    }
}

async fn run_unpair(json: bool) -> ExitCode {
    let data_dir = match paths::data_dir() {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };
    let key_store = KeyStore::system(&data_dir);

    match execute_unpair(&data_dir, &key_store).await {
        Ok(outcome) => {
            if json {
                let text = serde_json::to_string_pretty(&outcome).expect("unpair JSON");
                println!("{text}");
            } else if !outcome.was_paired {
                println!("Runner was already unpaired.");
            } else if outcome.notified_factory {
                if outcome.daemon_handled {
                    println!("Unpaired runner via running daemon and notified Software Factory.");
                } else {
                    println!("Unpaired runner and notified Software Factory.");
                }
            } else if outcome.daemon_handled {
                println!(
                    "Unpaired runner locally via running daemon. Could not reach Software Factory; remove this runner in Settings > Runners if it still appears."
                );
            } else {
                println!(
                    "Unpaired runner locally. Could not reach Software Factory; remove this runner in Settings > Runners if it still appears."
                );
            }
            ExitCode::SUCCESS
        }
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn run_status(json: bool) -> ExitCode {
    let data_dir = match paths::data_dir() {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };
    let key_store = KeyStore::system(&data_dir);
    let service = ServiceController::system();

    let status = build_status_output(&data_dir, &key_store, &service).await;
    if json {
        let text = serde_json::to_string_pretty(&status).expect("status JSON");
        println!("{text}");
    } else {
        print!("{}", render_status(&status));
    }
    ExitCode::SUCCESS
}

async fn run_daemon_cmd(data_dir_arg: Option<std::path::PathBuf>) -> ExitCode {
    let data_dir = match data_dir_arg {
        Some(dir) => match paths::resolve_data_dir(Some(dir), None)
            .and_then(|resolved| paths::ensure_data_dir(&resolved).map(|()| resolved))
        {
            Ok(dir) => dir,
            Err(err) => {
                eprintln!("error: {err}");
                return ExitCode::FAILURE;
            }
        },
        None => match paths::data_dir() {
            Ok(dir) => dir,
            Err(err) => {
                eprintln!("error: {err}");
                return ExitCode::FAILURE;
            }
        },
    };
    let key_store = KeyStore::system(&data_dir);
    let (shutdown_tx, shutdown_rx) = watch::channel(false);

    let signal_task = tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        let _ = shutdown_tx.send(true);
    });

    let result = daemon::run_daemon(data_dir, key_store, shutdown_rx).await;
    signal_task.abort();

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn run_service(action: ServiceAction) -> ExitCode {
    let controller = ServiceController::system();
    match action {
        ServiceAction::Install { in_place, json } => {
            let result = tokio::task::spawn_blocking(move || controller.install(in_place)).await;
            match result {
                Ok(Ok(install)) => {
                    if json {
                        let text = serde_json::to_string_pretty(&install).expect("install JSON");
                        println!("{text}");
                    } else {
                        print!("{}", render_service_status(&install.status));
                        for warning in &install.warnings {
                            if !install.status.warnings.contains(warning) {
                                println!("Warning:   {warning}");
                            }
                        }
                    }
                    ExitCode::SUCCESS
                }
                Ok(Err(err)) => {
                    eprintln!("error: {err}");
                    ExitCode::FAILURE
                }
                Err(_) => {
                    eprintln!("error: background service task failed unexpectedly");
                    ExitCode::FAILURE
                }
            }
        }
        other => {
            let json = match &other {
                ServiceAction::Uninstall { json }
                | ServiceAction::Start { json }
                | ServiceAction::Stop { json }
                | ServiceAction::Restart { json }
                | ServiceAction::Status { json } => *json,
                ServiceAction::Install { .. } => unreachable!(),
            };
            let result = tokio::task::spawn_blocking(move || match other {
                ServiceAction::Uninstall { .. } => controller.uninstall(),
                ServiceAction::Start { .. } => controller.start(),
                ServiceAction::Stop { .. } => controller.stop(),
                ServiceAction::Restart { .. } => controller.restart(),
                ServiceAction::Status { .. } => controller.status(),
                ServiceAction::Install { .. } => unreachable!(),
            })
            .await;

            match result {
                Ok(Ok(status)) => {
                    if json {
                        let text = serde_json::to_string_pretty(&status).expect("service JSON");
                        println!("{text}");
                    } else {
                        print!("{}", render_service_status(&status));
                    }
                    ExitCode::SUCCESS
                }
                Ok(Err(err)) => {
                    eprintln!("error: {err}");
                    ExitCode::FAILURE
                }
                Err(_) => {
                    eprintln!("error: background service task failed unexpectedly");
                    ExitCode::FAILURE
                }
            }
        }
    }
}

async fn run_ui(port: u16, no_open: bool) -> ExitCode {
    let data_dir = match paths::data_dir() {
        Ok(dir) => dir,
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };
    let key_store = KeyStore::system(&data_dir);
    let service = ServiceController::system();
    let options = UiOptions {
        port,
        open_browser: !no_open,
    };

    let running = match ui::start_ui(data_dir, key_store, service, options).await {
        Ok(running) => running,
        Err(UiError::OpenBrowser(err)) => {
            eprintln!("error: could not open browser: {err}");
            eprintln!("hint: re-run with `factory-runner ui --no-open` to print the URL instead.");
            return ExitCode::FAILURE;
        }
        Err(err) => {
            eprintln!("error: {err}");
            return ExitCode::FAILURE;
        }
    };

    if no_open {
        println!("{}", running.auth_url);
        let _ = io::stdout().flush();
    } else {
        eprintln!("Runner UI listening on http://{}", running.addr);
        if io::stderr().is_terminal() {
            eprintln!(
                "If your browser did not open (for example, Snap-confined Firefox), open this one-time link: {}",
                running.auth_url
            );
        }
        eprintln!("Press Ctrl+C to stop.");
    }

    let shutdown_handle = running.shutdown_handle();
    let signal_task = tokio::spawn(async move {
        wait_for_shutdown_signal().await;
        shutdown_handle.shutdown();
    });

    let result = running.wait().await;
    signal_task.abort();

    match result {
        Ok(()) => ExitCode::SUCCESS,
        Err(err) => {
            eprintln!("error: {err}");
            ExitCode::FAILURE
        }
    }
}

async fn wait_for_shutdown_signal() {
    #[cfg(unix)]
    {
        use tokio::signal::unix::{SignalKind, signal};
        match signal(SignalKind::terminate()) {
            Ok(mut sigterm) => {
                tokio::select! {
                    _ = tokio::signal::ctrl_c() => {}
                    _ = sigterm.recv() => {}
                }
            }
            Err(_) => {
                let _ = tokio::signal::ctrl_c().await;
            }
        }
    }
    #[cfg(not(unix))]
    {
        let _ = tokio::signal::ctrl_c().await;
    }
}
