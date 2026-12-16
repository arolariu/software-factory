use std::{
    net::{Ipv4Addr, SocketAddr},
    process::ExitCode,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

use factory_link::{LinkAddr, LinkEndpoint, LinkError, RelayChoice, generate_secret};
use tokio::{
    io::{AsyncBufReadExt, AsyncWriteExt, BufReader, DuplexStream, duplex},
    sync::oneshot,
    time::timeout,
};

use super::{
    Admit, BoundedLineReader, EVENT_QUEUE_CAPACITY, GatewayCommand, GatewayEvent, MAX_LINE_BYTES,
    MAX_STDOUT_EVENT_BYTES, MAX_UNAUTHENTICATED_CONNS, PolicyState, ReadLineError, RelaySetting,
    WriteEventError, run_gateway, run_gateway_inner, write_event,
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

async fn spawn_test_gateway_with_policy(
    pairing_timeout: Duration,
    allowed_keys: Vec<String>,
    revoked_keys: Vec<String>,
    allow_pairing: bool,
) -> (
    DuplexStream,
    BufReader<DuplexStream>,
    tokio::task::JoinHandle<ExitCode>,
    LinkAddr,
    Arc<Mutex<PolicyState>>,
) {
    let (mut cmd_tx, cmd_rx) = duplex(1 << 20);
    let (evt_tx, evt_rx) = duplex(1 << 20);
    let mut evt_reader = BufReader::new(evt_rx);
    let (policy_tx, policy_rx) = oneshot::channel();

    let handle = tokio::spawn(async move {
        run_gateway_inner(
            BufReader::new(cmd_rx),
            evt_tx,
            pairing_timeout,
            Some(policy_tx),
        )
        .await
    });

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

    let policy = within(policy_rx).await.expect("receives policy handle");
    (cmd_tx, evt_reader, handle, addr, policy)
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
    let (cmd_tx, evt_reader, handle, addr, _policy) =
        spawn_test_gateway_with_policy(pairing_timeout, allowed_keys, revoked_keys, allow_pairing)
            .await;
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
    assert_eq!(policy.admit("stranger-overflow"), Admit::Busy);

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

#[test]
fn policy_returns_busy_when_pairing_slots_full_and_reject_for_revoked() {
    let mut policy = PolicyState::new(["allowed-key".to_owned()], ["revoked-key".to_owned()], true);

    for i in 0..MAX_UNAUTHENTICATED_CONNS {
        assert_eq!(policy.admit(&format!("stranger-{i}")), Admit::Pairing);
    }
    assert_eq!(policy.unauth_active(), MAX_UNAUTHENTICATED_CONNS);

    // 9th unknown pairing attempt gets Busy (not Reject), without incrementing unauth_active.
    assert_eq!(policy.admit("stranger-9th"), Admit::Busy);
    assert_eq!(policy.unauth_active(), MAX_UNAUTHENTICATED_CONNS);

    // A revoked key is still rejected even when all pairing slots are full.
    assert_eq!(policy.admit("revoked-key"), Admit::Reject);

    // Paired keys remain authenticated even when pairing slots are full.
    assert_eq!(policy.admit("allowed-key"), Admit::Authenticated);

    // Releasing a slot allows the next pairing attempt.
    policy.release_unauth();
    assert_eq!(policy.admit("stranger-9th"), Admit::Pairing);
}

#[tokio::test]
async fn gateway_closes_excess_pairing_connection_gracefully_not_refused() {
    let revoked_runner = loopback_runner().await;
    let ninth_runner = loopback_runner().await;
    let mut pairing_runners = Vec::with_capacity(MAX_UNAUTHENTICATED_CONNS);
    for _ in 0..MAX_UNAUTHENTICATED_CONNS {
        pairing_runners.push(loopback_runner().await);
    }

    let (mut cmd_tx, mut evt_reader, handle, addr) = spawn_test_gateway(
        Duration::from_secs(10),
        Vec::new(),
        vec![revoked_runner.id()],
        true,
    )
    .await;

    // Fill all 8 pairing slots and hold them open.
    let mut held_conns = Vec::with_capacity(MAX_UNAUTHENTICATED_CONNS);
    for (idx, runner) in pairing_runners.iter().enumerate() {
        let conn = within(runner.dial(&addr)).await.unwrap();
        let (mut send, recv) = within(conn.open()).await.unwrap();
        send.write_all(format!("{{\"slot\":{idx}}}\n").as_bytes())
            .await
            .unwrap();
        send.flush().await.unwrap();

        match next_event(&mut evt_reader).await {
            GatewayEvent::ConnOpened { authenticated, .. } => assert!(!authenticated),
            other => panic!("expected unauthenticated ConnOpened for slot {idx}, got {other:?}"),
        }
        match next_event(&mut evt_reader).await {
            GatewayEvent::Frame { .. } => {}
            other => panic!("expected Frame for slot {idx}, got {other:?}"),
        }
        held_conns.push((conn, send, recv));
    }

    // 9th unknown peer must receive a graceful close (NOT LinkError::Refused).
    let ninth_result = within(async {
        let conn = ninth_runner.dial(&addr).await?;
        conn.accept_stream().await
    })
    .await;
    assert!(
        matches!(ninth_result, Err(LinkError::Connection(_))),
        "9th pairing attempt must close gracefully, got {ninth_result:?}"
    );

    // A revoked key must still receive LinkError::Refused even while all pairing slots are full.
    let revoked_result = within(async {
        let conn = revoked_runner.dial(&addr).await?;
        conn.accept_stream().await
    })
    .await;
    assert!(
        matches!(revoked_result, Err(LinkError::Refused)),
        "revoked key must still get LinkError::Refused when slots are full, got {revoked_result:?}"
    );

    send_cmd(&mut cmd_tx, &GatewayCommand::Shutdown).await;
    assert_eq!(within(handle).await.unwrap(), ExitCode::SUCCESS);

    drop(held_conns);
    for runner in pairing_runners {
        runner.close().await;
    }
    ninth_runner.close().await;
    revoked_runner.close().await;
}

#[tokio::test]
async fn gateway_shutdown_remains_responsive_under_stalled_stdout_backpressure() {
    let runner1 = loopback_runner().await;
    let runner2 = loopback_runner().await;

    let (mut cmd_tx, cmd_rx) = duplex(1 << 16);
    // Tiny stdout buffer so unread events quickly stall stdout and fill the bounded channel.
    let (evt_tx, evt_rx) = duplex(512);
    let mut evt_reader = BufReader::new(evt_rx);

    let handle = tokio::spawn(async move {
        run_gateway(BufReader::new(cmd_rx), evt_tx, Duration::from_secs(5)).await
    });

    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Init {
            secret_hex: hex::encode(generate_secret()),
            bind_addr: Some(SocketAddr::from((Ipv4Addr::LOCALHOST, 0))),
            direct_paths: true,
            relay: RelaySetting::None,
            allowed_keys: vec![runner1.id(), runner2.id()],
            revoked_keys: Vec::new(),
            allow_pairing: false,
        },
    )
    .await;

    let addr = match next_event(&mut evt_reader).await {
        GatewayEvent::Ready { addr, .. } => addr,
        other => panic!("expected Ready event, got {other:?}"),
    };

    // Establish two authenticated connections and record their conn_ids.
    let conn1 = within(runner1.dial(&addr)).await.unwrap();
    let (mut send1, _recv1) = within(conn1.open()).await.unwrap();
    send1.write_all(b"{\"m\":\"init1\"}\n").await.unwrap();
    send1.flush().await.unwrap();

    let conn1_id = match next_event(&mut evt_reader).await {
        GatewayEvent::ConnOpened { conn_id, .. } => conn_id,
        other => panic!("expected conn1 ConnOpened, got {other:?}"),
    };
    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id, .. } => assert_eq!(conn_id, conn1_id),
        other => panic!("expected conn1 init Frame, got {other:?}"),
    }

    let conn2 = within(runner2.dial(&addr)).await.unwrap();
    let (mut send2, _recv2) = within(conn2.open()).await.unwrap();
    send2.write_all(b"{\"m\":\"init2\"}\n").await.unwrap();
    send2.flush().await.unwrap();

    let conn2_id = match next_event(&mut evt_reader).await {
        GatewayEvent::ConnOpened { conn_id, .. } => conn_id,
        other => panic!("expected conn2 ConnOpened, got {other:?}"),
    };
    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id, .. } => assert_eq!(conn_id, conn2_id),
        other => panic!("expected conn2 init Frame, got {other:?}"),
    }

    // Stop reading `evt_reader` (keep it alive so stdout stalls instead of returning BrokenPipe),
    // and flood more than EVENT_QUEUE_CAPACITY frames so both stdout and the bounded channel fill.
    let frame_payload = format!("{}\n", "x".repeat(512));
    let flood_count = EVENT_QUEUE_CAPACITY + 32;
    let flood_task = tokio::spawn(async move {
        for _ in 0..flood_count {
            if send1.write_all(frame_payload.as_bytes()).await.is_err() {
                break;
            }
        }
        let _ = send1.flush().await;
    });

    // Give the gateway time to stall stdout and saturate the bounded event channel.
    tokio::time::sleep(Duration::from_millis(150)).await;

    // Close on conn1 must still take effect promptly even while stdout is stalled and full.
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Close {
            conn_id: conn1_id,
            refused: false,
        },
    )
    .await;
    let conn1_closed = timeout(Duration::from_secs(2), conn1.accept_stream())
        .await
        .expect("Close command must close conn1 promptly under stdout backpressure");
    assert!(
        matches!(conn1_closed, Err(LinkError::Connection(_))),
        "expected graceful close on conn1, got {conn1_closed:?}"
    );

    // Shutdown must also complete promptly without hanging on the stalled stdout pipe.
    send_cmd(&mut cmd_tx, &GatewayCommand::Shutdown).await;
    let exit_code = timeout(Duration::from_secs(2), handle)
        .await
        .expect("Shutdown must complete promptly under stalled stdout backpressure")
        .unwrap();
    assert_eq!(exit_code, ExitCode::SUCCESS);

    let conn2_closed = timeout(Duration::from_secs(2), conn2.accept_stream())
        .await
        .expect("conn2 closes on shutdown");
    assert!(
        matches!(conn2_closed, Err(LinkError::Connection(_))),
        "expected graceful close on conn2, got {conn2_closed:?}"
    );

    flood_task.abort();
    drop(evt_reader);
    drop(send2);
    drop(conn1);
    drop(conn2);
    runner1.close().await;
    runner2.close().await;
}

#[tokio::test]
async fn write_event_bounds_serialized_size_and_allows_worst_case_1mib_frame() {
    assert_eq!(MAX_STDOUT_EVENT_BYTES, 6 * MAX_LINE_BYTES + 4096);

    // Worst-case 1 MiB line: every byte escapes to 6 bytes (`\u0000`) in JSON.
    let worst_case_frame = GatewayEvent::Frame {
        conn_id: "00000000-0000-0000-0000-000000000000".to_owned(),
        line: "\0".repeat(MAX_LINE_BYTES),
    };
    let mut ok_out = Vec::new();
    write_event(&mut ok_out, &worst_case_frame)
        .await
        .expect("worst-case 1 MiB JSON-escaped frame must fit within MAX_STDOUT_EVENT_BYTES");
    assert!(ok_out.len() <= MAX_STDOUT_EVENT_BYTES + 1);

    // An event whose serialized JSON exceeds MAX_STDOUT_EVENT_BYTES must never be emitted.
    let oversized_frame = GatewayEvent::Frame {
        conn_id: "00000000-0000-0000-0000-000000000000".to_owned(),
        line: "a".repeat(MAX_STDOUT_EVENT_BYTES),
    };
    let mut blocked_out = Vec::new();
    let res = write_event(&mut blocked_out, &oversized_frame).await;
    assert!(
        matches!(res, Err(WriteEventError::Oversized)),
        "expected WriteEventError::Oversized, got {res:?}"
    );
    assert!(
        blocked_out.is_empty(),
        "oversized event must write 0 bytes to stdout"
    );
}

#[tokio::test]
async fn gateway_close_interrupts_stalled_quic_write() {
    let runner = loopback_runner().await;
    let (mut cmd_tx, mut evt_reader, handle, addr) = spawn_test_gateway(
        Duration::from_secs(10),
        vec![runner.id()],
        Vec::new(),
        false,
    )
    .await;

    let conn = within(runner.dial(&addr)).await.unwrap();
    let (mut send, _recv) = within(conn.open()).await.unwrap();
    send.write_all(b"{\"m\":\"hello\"}\n").await.unwrap();
    send.flush().await.unwrap();

    let conn_id = match next_event(&mut evt_reader).await {
        GatewayEvent::ConnOpened {
            conn_id,
            authenticated,
            ..
        } => {
            assert!(authenticated);
            conn_id
        }
        other => panic!("expected authenticated ConnOpened, got {other:?}"),
    };
    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id: id, .. } => assert_eq!(id, conn_id),
        other => panic!("expected hello Frame, got {other:?}"),
    }

    // Peer keeps `_recv` open without reading, so large outbound writes saturate QUIC stream
    // flow control and stall `write_conn_line` while leaving extra Send commands queued behind it.
    let mut send_line = serde_json::to_string(&GatewayCommand::Send {
        conn_id: conn_id.clone(),
        line: "x".repeat(512 * 1024),
    })
    .expect("serializes large send command");
    send_line.push('\n');
    for _ in 0..16 {
        cmd_tx
            .write_all(send_line.as_bytes())
            .await
            .expect("writes large send cmd");
    }
    cmd_tx.flush().await.expect("flushes large send cmds");

    // Let the gateway fill QUIC flow control and block inside `write_conn_line`.
    tokio::time::sleep(Duration::from_millis(100)).await;

    // Prove the connection task is actually stalled inside `write_conn_line`: an inbound frame
    // sent by the peer cannot be read while the outbound QUIC write is blocked on flow control.
    send.write_all(b"{\"m\":\"probe\"}\n").await.unwrap();
    send.flush().await.unwrap();
    let probe_event = timeout(Duration::from_millis(100), next_event(&mut evt_reader)).await;
    assert!(
        probe_event.is_err(),
        "expected outbound QUIC write to be stalled on flow control, but gateway processed {probe_event:?}"
    );

    let close_started = Instant::now();
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Close {
            conn_id: conn_id.clone(),
            refused: true,
        },
    )
    .await;

    let closed_event = timeout(Duration::from_secs(1), next_event(&mut evt_reader))
        .await
        .expect("Close must interrupt stalled QUIC write within 1 second");
    assert!(
        close_started.elapsed() < Duration::from_secs(1),
        "Close must complete promptly"
    );
    match closed_event {
        GatewayEvent::ConnClosed {
            conn_id: closed_id,
            reason,
        } => {
            assert_eq!(closed_id, conn_id);
            assert_eq!(reason, "refused");
        }
        other => panic!("expected ConnClosed(refused), got {other:?}"),
    }

    let peer_closed = timeout(Duration::from_secs(1), conn.accept_stream())
        .await
        .expect("peer observes refused close promptly");
    assert!(
        matches!(peer_closed, Err(LinkError::Refused)),
        "expected LinkError::Refused, got {peer_closed:?}"
    );

    send_cmd(&mut cmd_tx, &GatewayCommand::Shutdown).await;
    assert_eq!(within(handle).await.unwrap(), ExitCode::SUCCESS);

    drop(_recv);
    drop(send);
    drop(conn);
    runner.close().await;
}

#[tokio::test]
async fn gateway_pairing_deadline_interrupts_stalled_quic_write() {
    let stranger = loopback_runner().await;
    let pairing_timeout = Duration::from_millis(250);

    let (mut cmd_tx, mut evt_reader, handle, addr, policy) =
        spawn_test_gateway_with_policy(pairing_timeout, Vec::new(), Vec::new(), true).await;

    let conn = within(stranger.dial(&addr)).await.unwrap();
    let (mut send, _recv) = within(conn.open()).await.unwrap();
    send.write_all(b"{\"jsonrpc\":\"2.0\",\"method\":\"pair.claim\"}\n")
        .await
        .unwrap();
    send.flush().await.unwrap();

    let conn_id = match next_event(&mut evt_reader).await {
        GatewayEvent::ConnOpened {
            conn_id,
            authenticated,
            ..
        } => {
            assert!(!authenticated);
            conn_id
        }
        other => panic!("expected unauthenticated ConnOpened, got {other:?}"),
    };
    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id: id, .. } => assert_eq!(id, conn_id),
        other => panic!("expected pair.claim Frame, got {other:?}"),
    }
    assert_eq!(policy.lock().unwrap().unauth_active(), 1);

    // Peer keeps `_recv` open without reading while gateway writes saturate QUIC flow control.
    let mut send_line = serde_json::to_string(&GatewayCommand::Send {
        conn_id: conn_id.clone(),
        line: "y".repeat(512 * 1024),
    })
    .expect("serializes large send command");
    send_line.push('\n');
    for _ in 0..16 {
        cmd_tx
            .write_all(send_line.as_bytes())
            .await
            .expect("writes large send cmd");
    }
    cmd_tx.flush().await.expect("flushes large send cmds");

    // Send a probe frame from the peer after queueing the flood: because `handle_connection` is
    // blocked inside `write_conn_line` on QUIC flow control, it will not read this frame or reset
    // the pairing deadline, and the next event must be `ConnClosed(pairing_timeout)`.
    let _ = send.write_all(b"{\"m\":\"probe\"}\n").await;
    let _ = send.flush().await;

    let closed_event = timeout(Duration::from_secs(2), next_event(&mut evt_reader))
        .await
        .expect("pairing deadline must interrupt stalled QUIC write");
    match closed_event {
        GatewayEvent::ConnClosed {
            conn_id: closed_id,
            reason,
        } => {
            assert_eq!(closed_id, conn_id);
            assert_eq!(reason, "pairing_timeout");
        }
        other => panic!("expected ConnClosed(pairing_timeout), got {other:?}"),
    }

    assert_eq!(
        policy.lock().unwrap().unauth_active(),
        0,
        "pairing slot must be released when stalled write times out"
    );

    let peer_closed = timeout(Duration::from_secs(1), conn.accept_stream())
        .await
        .expect("peer observes pairing timeout close");
    assert!(
        matches!(peer_closed, Err(LinkError::Connection(_))),
        "expected graceful close on pairing timeout, got {peer_closed:?}"
    );

    send_cmd(&mut cmd_tx, &GatewayCommand::Shutdown).await;
    assert_eq!(within(handle).await.unwrap(), ExitCode::SUCCESS);

    drop(_recv);
    drop(send);
    drop(conn);
    stranger.close().await;
}

#[tokio::test]
async fn gateway_validates_relay_settings_and_forwards_session_rpc_frames() {
    // 1. Verify RelaySetting::{None, N0, Url} init JSON parsing.
    let secret_hex = hex::encode(generate_secret());
    for (relay_json, expected) in [
        (r#"{"mode":"none"}"#, RelaySetting::None),
        (r#"{"mode":"n0"}"#, RelaySetting::N0),
        (
            r#"{"mode":"url","url":"https://relay.example.com"}"#,
            RelaySetting::Url {
                url: "https://relay.example.com".to_owned(),
            },
        ),
    ] {
        let raw = format!(
            r#"{{"type":"init","secretHex":"{secret_hex}","directPaths":true,"relay":{relay_json},"allowedKeys":[],"revokedKeys":[],"allowPairing":false}}"#
        );
        let cmd: GatewayCommand = serde_json::from_str(&raw).expect("parses init command");
        match cmd {
            GatewayCommand::Init { relay, .. } => assert_eq!(relay, expected),
            other => panic!("expected Init command, got {other:?}"),
        }
    }

    // 2. Confirm direct_paths: false with RelaySetting::None fails cleanly with Fatal + FAILURE.
    {
        let (mut cmd_tx, cmd_rx) = duplex(1 << 16);
        let (evt_tx, evt_rx) = duplex(1 << 16);
        let mut evt_reader = BufReader::new(evt_rx);

        let handle = tokio::spawn(async move {
            run_gateway(BufReader::new(cmd_rx), evt_tx, Duration::from_secs(5)).await
        });

        send_cmd(
            &mut cmd_tx,
            &GatewayCommand::Init {
                secret_hex: hex::encode(generate_secret()),
                bind_addr: None,
                direct_paths: false,
                relay: RelaySetting::None,
                allowed_keys: Vec::new(),
                revoked_keys: Vec::new(),
                allow_pairing: false,
            },
        )
        .await;

        match next_event(&mut evt_reader).await {
            GatewayEvent::Fatal { code, message } => {
                assert_eq!(code, "bind_failed");
                assert!(!message.is_empty());
            }
            other => panic!("expected Fatal(bind_failed), got {other:?}"),
        }
        assert_eq!(within(handle).await.unwrap(), ExitCode::FAILURE);
    }

    // 3. Verify bidirectional forwarding of lease.offer, tool.call, and gateway.relay_updated
    // over real loopback QUIC.
    let runner = loopback_runner().await;
    let (mut cmd_tx, mut evt_reader, handle, addr) = spawn_test_gateway(
        Duration::from_secs(10),
        vec![runner.id()],
        Vec::new(),
        false,
    )
    .await;

    let conn = within(runner.dial(&addr)).await.unwrap();
    let (mut send, recv) = within(conn.open()).await.unwrap();
    let mut recv_lines = BufReader::new(recv);

    let tool_call_line = r#"{"jsonrpc":"2.0","id":2,"method":"tool.call","params":{"leaseId":"lease-1","epoch":1,"sessionId":"sess-1","callId":"c-1","tool":"github__list_issues","arguments":{"state":"open"}}}"#;
    send.write_all(format!("{tool_call_line}\n").as_bytes())
        .await
        .unwrap();
    send.flush().await.unwrap();

    let conn_id = match next_event(&mut evt_reader).await {
        GatewayEvent::ConnOpened {
            conn_id,
            authenticated,
            ..
        } => {
            assert!(authenticated);
            conn_id
        }
        other => panic!("expected ConnOpened, got {other:?}"),
    };
    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id: id, line } => {
            assert_eq!(id, conn_id);
            assert_eq!(line, tool_call_line);
        }
        other => panic!("expected tool.call Frame, got {other:?}"),
    }

    // Factory -> Runner: lease.offer request and gateway.relay_updated notification
    let lease_offer_line = r#"{"jsonrpc":"2.0","id":10,"method":"lease.offer","params":{"leaseId":"lease-1","epoch":1}}"#;
    let relay_updated_line = r#"{"jsonrpc":"2.0","method":"gateway.relay_updated","params":{"relay":"https://relay.example.com"}}"#;
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Send {
            conn_id: conn_id.clone(),
            line: lease_offer_line.to_owned(),
        },
    )
    .await;
    send_cmd(
        &mut cmd_tx,
        &GatewayCommand::Send {
            conn_id: conn_id.clone(),
            line: relay_updated_line.to_owned(),
        },
    )
    .await;

    let mut received_offer = String::new();
    within(recv_lines.read_line(&mut received_offer))
        .await
        .unwrap();
    assert_eq!(received_offer.trim_end(), lease_offer_line);

    let mut received_relay = String::new();
    within(recv_lines.read_line(&mut received_relay))
        .await
        .unwrap();
    assert_eq!(received_relay.trim_end(), relay_updated_line);

    // Runner -> Factory: response to lease.offer
    let lease_offer_reply = r#"{"jsonrpc":"2.0","id":10,"result":{"accepted":true}}"#;
    send.write_all(format!("{lease_offer_reply}\n").as_bytes())
        .await
        .unwrap();
    send.flush().await.unwrap();

    match next_event(&mut evt_reader).await {
        GatewayEvent::Frame { conn_id: id, line } => {
            assert_eq!(id, conn_id);
            assert_eq!(line, lease_offer_reply);
        }
        other => panic!("expected lease.offer reply Frame, got {other:?}"),
    }

    send_cmd(&mut cmd_tx, &GatewayCommand::Shutdown).await;
    assert_eq!(within(handle).await.unwrap(), ExitCode::SUCCESS);

    drop(recv_lines);
    drop(send);
    drop(conn);
    runner.close().await;
}
