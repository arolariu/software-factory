use std::{
    net::{Ipv4Addr, SocketAddr},
    process::ExitCode,
    time::Duration,
};

use factory_link::{LinkAddr, LinkEndpoint, LinkError, RelayChoice, generate_secret};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, duplex},
    time::timeout,
};

use super::{
    Admit, BoundedLineReader, GatewayCommand, GatewayEvent, MAX_LINE_BYTES,
    MAX_UNAUTHENTICATED_CONNS, PolicyState, ReadLineError, RelaySetting, run_gateway,
};

async fn within<T>(future: impl Future<Output = T>) -> T {
    timeout(Duration::from_secs(10), future)
        .await
        .expect("finishes within 10 seconds")
}

async fn loopback_runner() -> LinkEndpoint {
    let loopback = SocketAddr::from((Ipv4Addr::LOCALHOST, 0));
    LinkEndpoint::bind_on(generate_secret(), RelayChoice::None, true, Some(loopback))
        .await
        .expect("binds loopback runner")
}

async fn send_cmd(writer: &mut DuplexStream, cmd: &GatewayCommand) {
    let mut line = serde_json::to_string(cmd).expect("serializes command");
    line.push('\n');
    writer.write_all(line.as_bytes()).await.expect("writes cmd");
    writer.flush().await.expect("flushes cmd");
}

async fn next_event(reader: &mut BufReader<DuplexStream>) -> GatewayEvent {
    let mut line = String::new();
    let n = within(reader.read_line(&mut line))
        .await
        .expect("reads event line");
    assert!(n > 0, "unexpected EOF waiting for gateway event");
    serde_json::from_str(&line).unwrap_or_else(|err| panic!("invalid event JSON {line:?}: {err}"))
}

async fn spawn_test_gateway(
    pairing_timeout: Duration,
    allowed_keys: Vec<String>,
    revoked_keys: Vec<String>,
    allow_pairing: bool,
) -> (
    DuplexStream,
    BufReader<DuplexStream>,
    tokio::task::JoinHandle<ExitCode>,
    LinkAddr,
) {
    let (mut cmd_tx, cmd_rx) = duplex(1 << 20);
    let (evt_tx, evt_rx) = duplex(1 << 20);
    let mut evt_reader = BufReader::new(evt_rx);

    let handle =
        tokio::spawn(
            async move { run_gateway(BufReader::new(cmd_rx), evt_tx, pairing_timeout).await },
        );

    let secret_hex = hex::encode(generate_secret());
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Init {
            secret_hex,
            bind_addr: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))),
            direct_paths: true,
            relay: RelaySetting::None,
            allowed_keys,
            revoked_keys,
            allow_pairing,
        },
    )
    .await;

    let addr = match next_event(&mut evt_reader).await {
        GatewayEvent::Ready { addr, bound_port } => {
            assert_ne!(bound_port, 0);
            assert_eq!(addr.direct.first().map(SocketAddr::port), Some(bound_port));
            addr
        }
        other => panic!("expected Ready event, got {other:?}"),
    };

    (cmd_tx, evt_reader, handle, addr)
}

#[test]
fn policy_rejects_revoked_key_even_while_pairing_is_open() {
    let mut policy = PolicyState::new(["paired-key".to_owned()], ["revoked-key".to_owned()], true);

    assert_eq!(policy.admit("revoked-key"), Admit::Reject);
    assert_eq!(policy.admit("paired-key"), Admit::Authenticated);
    assert_eq!(policy.unauth_active(), 0);

    // Unknown keys can take up to MAX_UNAUTHENTICATED_CONNS (8) concurrent slots.
    for i in 0..MAX_UNAUTHENTICATED_CONNS {
        assert_eq!(policy.admit(&format!("stranger-{i}")), Admit::Pairing);
    }
    assert_eq!(policy.unauth_active(), MAX_UNAUTHENTICATED_CONNS);
    assert_eq!(policy.admit("stranger-overflow"), Admit::Reject);

    // Releasing a slot allows a new pairing connection.
    policy.release_unauth();
    assert_eq!(policy.admit("stranger-after-release"), Admit::Pairing);

    // A key listed in both allowed and revoked is rejected.
    policy.update(["both-key".to_owned()], ["both-key".to_owned()], true);
    assert_eq!(policy.admit("both-key"), Admit::Reject);

    // Unknown keys are rejected when pairing is closed.
    policy.update(Vec::new(), Vec::new(), false);
    assert_eq!(policy.admit("unknown-key"), Admit::Reject);
}

#[tokio::test]
async fn bounded_line_reader_rejects_lines_over_1mib() {
    let oversized = vec![b'a'; MAX_LINE_BYTES + 1];
    let mut reader = BoundedLineReader::new(oversized.as_slice(), MAX_LINE_BYTES);
    assert_eq!(reader.next_line().await, Err(ReadLineError::TooLarge));

    // A line of exactly MAX_LINE_BYTES followed by '\n' is accepted.
    let mut exact = vec![b'b'; MAX_LINE_BYTES];
    exact.push(b'\n');
    let mut exact_reader = BoundedLineReader::new(exact.as_slice(), MAX_LINE_BYTES);
    let line = exact_reader
        .next_line()
        .await
        .expect("exact 1 MiB line succeeds")
        .expect("returns Some(line)");
    assert_eq!(line.len(), MAX_LINE_BYTES);
    assert_eq!(exact_reader.next_line().await, Ok(None));
}

#[tokio::test]
async fn gateway_closes_unauthenticated_stream_after_deadline() {
    let paired_runner = loopback_runner().await;
    let silent_stranger = loopback_runner().await;
    let idle_after_frame_stranger = loopback_runner().await;

    let pairing_timeout = Duration::from_millis(150);
    let (mut cmd_tx, mut evt_reader, handle, addr) =
        spawn_test_gateway(pairing_timeout, vec![paired_runner.id()], Vec::new(), true).await;

    // 1. Paired runner connects and sends a frame.
    let paired_conn = within(paired_runner.dial(&addr)).await.unwrap();
    let (mut paired_send, paired_recv) = within(paired_conn.open()).await.unwrap();
    let mut paired_lines = BoundedLineReader::new(paired_recv, MAX_LINE_BYTES);
    paired_send
        .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"hello\"}\n")
        .await
        .unwrap();
    paired_send.flush().await.unwrap();

    let paired_conn_id = match next_event(&mut evt_reader).await {
        GatewayEvent::ConnOpened {
            conn_id,
            remote_key,
            authenticated,
            ..
        } => {
            assert_eq!(remote_key, paired_runner.id());
            assert!(authenticated);
            conn_id
        }
        other => panic!("expected paired ConnOpened, got {other:?}"),
    };
    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id, line } => {
            assert_eq!(conn_id, paired_conn_id);
            assert!(line.contains("hello"));
        }
        other => panic!("expected paired hello Frame, got {other:?}"),
    }

    // 2. Completely silent unauthenticated stranger connects without opening a stream.
    let silent_conn = within(silent_stranger.dial(&addr)).await.unwrap();
    let silent_closed = timeout(Duration::from_secs(2), silent_conn.accept_stream())
        .await
        .expect("silent unauthenticated connection closes after pairing_timeout");
    assert!(
        matches!(silent_closed, Err(LinkError::Connection(_))),
        "silent pairing timeout should close gracefully, got {silent_closed:?}"
    );

    // 3. Unauthenticated stranger opens a stream, sends one frame, then goes silent.
    let idle_conn = within(idle_after_frame_stranger.dial(&addr)).await.unwrap();
    let (mut idle_send, idle_recv) = within(idle_conn.open()).await.unwrap();
    let mut idle_lines = BoundedLineReader::new(idle_recv, MAX_LINE_BYTES);
    idle_send
        .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"pair.claim\"}\n")
        .await
        .unwrap();
    idle_send.flush().await.unwrap();

    let idle_conn_id = match next_event(&mut evt_reader).await {
        GatewayEvent::ConnOpened {
            conn_id,
            remote_key,
            authenticated,
            ..
        } => {
            assert_eq!(remote_key, idle_after_frame_stranger.id());
            assert!(!authenticated);
            conn_id
        }
        other => panic!("expected unauthenticated ConnOpened, got {other:?}"),
    };
    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id, .. } => assert_eq!(conn_id, idle_conn_id),
        other => panic!("expected pair.claim Frame, got {other:?}"),
    }

    // Wait for the idle unauthenticated connection to be closed by the gateway.
    match next_event(&mut evt_reader).await {
        GatewayEvent::ConnClosed { conn_id, .. } => assert_eq!(conn_id, idle_conn_id),
        other => panic!("expected ConnClosed for idle pairing conn, got {other:?}"),
    }
    let idle_read = timeout(Duration::from_secs(2), idle_lines.next_line())
        .await
        .expect("idle stranger observes close");
    assert!(
        matches!(idle_read, Ok(None) | Err(_)),
        "expected closed stream, got {idle_read:?}"
    );

    // 4. Unrelated paired runner is still alive and exchanging frames well past pairing_timeout.
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Send {
            conn_id: paired_conn_id.clone(),
            line: "{\"jsonrpc\":\"2.0\",\"result\":\"welcome\"}".to_owned(),
        },
    )
    .await;
    let welcome = within(paired_lines.next_line())
        .await
        .expect("paired stream still open")
        .expect("welcome frame present");
    assert!(welcome.contains("welcome"));

    paired_send
        .write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"heartbeat\"}\n")
        .await
        .unwrap();
    paired_send.flush().await.unwrap();
    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id, line } => {
            assert_eq!(conn_id, paired_conn_id);
            assert!(line.contains("heartbeat"));
        }
        other => panic!("expected paired heartbeat Frame, got {other:?}"),
    }

    send_cmd(&mut cmd_tx, &GatewayCommand::Shutdown).await;
    assert_eq!(within(handle).await.unwrap(), ExitCode::SUCCESS);

    paired_runner.close().await;
    silent_stranger.close().await;
    idle_after_frame_stranger.close().await;
}

#[tokio::test]
async fn gateway_full_lifecycle_over_real_loopback_quic() {
    let runner = loopback_runner().await;
    let runner_key = runner.id();

    let (mut cmd_tx, mut evt_reader, handle, addr) =
        spawn_test_gateway(Duration::from_secs(5), Vec::new(), Vec::new(), true).await;

    // Phase 1: Unauthenticated pairing connection: pair.claim -> needs_copilot.
    let pair_conn = within(runner.dial(&addr)).await.unwrap();
    let (mut pair_send, pair_recv) = within(pair_conn.open()).await.unwrap();
    let mut pair_lines = BoundedLineReader::new(pair_recv, MAX_LINE_BYTES);

    let pair_claim = r#"{"jsonrpc":"2.0","id":1,"method":"pair.claim","params":{"token":"t1"}}"#;
    pair_send
        .write_all(format!("{pair_claim}\n").as_bytes())
        .await
        .unwrap();
    pair_send.flush().await.unwrap();

    let pair_conn_id = match next_event(&mut evt_reader).await {
        GatewayEvent::ConnOpened {
            conn_id,
            remote_key,
            path,
            authenticated,
        } => {
            assert_eq!(remote_key, runner_key);
            assert_eq!(path.as_deref(), Some("direct"));
            assert!(!authenticated);
            conn_id
        }
        other => panic!("expected pairing ConnOpened, got {other:?}"),
    };

    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id, line } => {
            assert_eq!(conn_id, pair_conn_id);
            assert_eq!(line, pair_claim);
        }
        other => panic!("expected pair.claim Frame, got {other:?}"),
    }

    let needs_copilot = r#"{"jsonrpc":"2.0","id":1,"result":{"state":"needs_copilot"}}"#;
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Send {
            conn_id: pair_conn_id.clone(),
            line: needs_copilot.to_owned(),
        },
    )
    .await;
    assert_eq!(
        within(pair_lines.next_line()).await.unwrap().as_deref(),
        Some(needs_copilot)
    );

    // Phase 2: Policy update adds runner key; close pairing conn and reconnect authenticated.
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Policy {
            allowed_keys: vec![runner_key.clone()],
            revoked_keys: Vec::new(),
            allow_pairing: false,
        },
    )
    .await;
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Close {
            conn_id: pair_conn_id.clone(),
            refused: false,
        },
    )
    .await;
    match next_event(&mut evt_reader).await {
        GatewayEvent::ConnClosed { conn_id, .. } => assert_eq!(conn_id, pair_conn_id),
        other => panic!("expected pairing ConnClosed, got {other:?}"),
    }
    drop(pair_lines);
    drop(pair_send);
    drop(pair_conn);

    // Phase 3: Reconnect as authenticated runner: hello / welcome -> heartbeat -> pairing.updated.
    let auth_conn = within(runner.dial(&addr)).await.unwrap();
    let (mut auth_send, auth_recv) = within(auth_conn.open()).await.unwrap();
    let mut auth_lines = BoundedLineReader::new(auth_recv, MAX_LINE_BYTES);

    let hello = r#"{"jsonrpc":"2.0","id":2,"method":"hello","params":{"version":"1"}}"#;
    auth_send
        .write_all(format!("{hello}\n").as_bytes())
        .await
        .unwrap();
    auth_send.flush().await.unwrap();

    let auth_conn_id = match next_event(&mut evt_reader).await {
        GatewayEvent::ConnOpened {
            conn_id,
            remote_key,
            path,
            authenticated,
        } => {
            assert_eq!(remote_key, runner_key);
            assert_eq!(path.as_deref(), Some("direct"));
            assert!(authenticated);
            conn_id
        }
        other => panic!("expected authenticated ConnOpened, got {other:?}"),
    };

    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id, line } => {
            assert_eq!(conn_id, auth_conn_id);
            assert_eq!(line, hello);
        }
        other => panic!("expected hello Frame, got {other:?}"),
    }

    let welcome = r#"{"jsonrpc":"2.0","id":2,"result":{"ok":true}}"#;
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Send {
            conn_id: auth_conn_id.clone(),
            line: welcome.to_owned(),
        },
    )
    .await;
    assert_eq!(
        within(auth_lines.next_line()).await.unwrap().as_deref(),
        Some(welcome)
    );

    let heartbeat = r#"{"jsonrpc":"2.0","method":"heartbeat","params":{}}"#;
    auth_send
        .write_all(format!("{heartbeat}\n").as_bytes())
        .await
        .unwrap();
    auth_send.flush().await.unwrap();
    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id, line } => {
            assert_eq!(conn_id, auth_conn_id);
            assert_eq!(line, heartbeat);
        }
        other => panic!("expected heartbeat Frame, got {other:?}"),
    }

    let pairing_updated =
        r#"{"jsonrpc":"2.0","method":"pairing.updated","params":{"state":"paired"}}"#;
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Send {
            conn_id: auth_conn_id.clone(),
            line: pairing_updated.to_owned(),
        },
    )
    .await;
    assert_eq!(
        within(auth_lines.next_line()).await.unwrap().as_deref(),
        Some(pairing_updated)
    );

    // Phase 4: Unpair runner -> runner.unpaired + Close { refused: true } + Policy revoking key.
    let runner_unpaired = r#"{"jsonrpc":"2.0","method":"runner.unpaired","params":{}}"#;
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Send {
            conn_id: auth_conn_id.clone(),
            line: runner_unpaired.to_owned(),
        },
    )
    .await;
    assert_eq!(
        within(auth_lines.next_line()).await.unwrap().as_deref(),
        Some(runner_unpaired)
    );

    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Close {
            conn_id: auth_conn_id.clone(),
            refused: true,
        },
    )
    .await;
    match next_event(&mut evt_reader).await {
        GatewayEvent::ConnClosed { conn_id, .. } => assert_eq!(conn_id, auth_conn_id),
        other => panic!("expected auth ConnClosed, got {other:?}"),
    }
    let refused_close = within(auth_conn.accept_stream()).await;
    assert!(
        matches!(refused_close, Err(LinkError::Refused)),
        "expected Close(refused: true) to deliver LinkError::Refused, got {refused_close:?}"
    );
    drop(auth_lines);
    drop(auth_send);
    drop(auth_conn);

    // Move key to revokedKeys while re-opening allowPairing: true.
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Policy {
            allowed_keys: Vec::new(),
            revoked_keys: vec![runner_key],
            allow_pairing: true,
        },
    )
    .await;

    // Ensure the Policy command has been processed by the gateway before redialing by sending a
    // benign no-op or waiting briefly via a fresh connection attempt; wait — Policy is processed
    // sequentially on stdin, let's verify a subsequent dial returns LinkError::Refused.
    // Give the gateway loop a brief turn if needed, or even better: verify immediately after a
    // short yield so stdin processing completes before QUIC dial arrives.
    tokio::time::sleep(Duration::from_millis(50)).await;

    let redial = within(async {
        let conn = runner.dial(&addr).await?;
        conn.accept_stream().await
    })
    .await;
    assert!(
        matches!(redial, Err(LinkError::Refused)),
        "revoked key must receive LinkError::Refused even when allowPairing is true, got {redial:?}"
    );

    send_cmd(&mut cmd_tx, &GatewayCommand::Shutdown).await;
    assert_eq!(within(handle).await.unwrap(), ExitCode::SUCCESS);
    runner.close().await;
}

#[test]
fn wire_format_matches_ndjson_contract() {
    let init_json = r#"{"type":"init","secretHex":"super-secret-value","bindAddr":"127.0.0.1:0","directPaths":true,"relay":{"mode":"url","url":"https://relay.example.com"},"allowedKeys":["k1"],"revokedKeys":["k2"],"allowPairing":true}"#;
    let init_cmd: GatewayCommand = serde_json::from_str(init_json).unwrap();
    assert!(!format!("{init_cmd:?}").contains("super-secret-value"));
    assert_eq!(
        serde_json::to_string(&RelaySetting::None).unwrap(),
        r#"{"mode":"none"}"#
    );
    assert_eq!(
        serde_json::to_string(&RelaySetting::N0).unwrap(),
        r#"{"mode":"n0"}"#
    );
    assert_eq!(
        serde_json::to_string(&RelaySetting::Url {
            url: "https://relay.example.com".to_owned(),
        })
        .unwrap(),
        r#"{"mode":"url","url":"https://relay.example.com"}"#
    );

    let close_default: GatewayCommand =
        serde_json::from_str(r#"{"type":"close","connId":"c1"}"#).unwrap();
    assert_eq!(
        close_default,
        GatewayCommand::Close {
            conn_id: "c1".to_owned(),
            refused: false,
        }
    );

    let opened_json = serde_json::to_string(&GatewayEvent::ConnOpened {
        conn_id: "c1".to_owned(),
        remote_key: "rk1".to_owned(),
        path: Some("direct".to_owned()),
        authenticated: true,
    })
    .unwrap();
    assert_eq!(
        opened_json,
        r#"{"type":"conn_opened","connId":"c1","remoteKey":"rk1","path":"direct","authenticated":true}"#
    );
}

#[tokio::test]
async fn init_invalid_secret_emits_fatal_without_leaking_secret() {
    let sentinel = "do-not-leak-this-secret-hex";
    let init_line = format!(
        r#"{{"type":"init","secretHex":"{sentinel}","directPaths":true,"relay":{{"mode":"none"}}}}"#
    );
    let input = format!("{init_line}\n");
    let mut output = Vec::new();

    let code = run_gateway(
        BufReader::new(input.as_bytes()),
        &mut output,
        Duration::from_secs(1),
    )
    .await;

    assert_eq!(code, ExitCode::FAILURE);
    let out_str = String::from_utf8(output).unwrap();
    assert!(
        !out_str.contains(sentinel),
        "fatal output must never contain secretHex: {out_str}"
    );
    let event: GatewayEvent = serde_json::from_str(out_str.trim()).unwrap();
    assert!(matches!(event, GatewayEvent::Fatal { .. }), "{event:?}");
}
