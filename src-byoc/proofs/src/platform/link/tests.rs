use std::{collections::BTreeMap, fs, io, path::Path, time::Duration};

use factory_link::{LinkAddr, PathKind, RelayChoice, generate_secret};
use tokio::{
    io::{AsyncWriteExt, duplex, split},
    time::sleep,
};

use super::{
    BULK_BYTES, BULK_FRAME, Listener, MAX_FRAME, PINGS, Stats, echo, is_n0_relay, listener_key,
    loopback, read_frame, same_computer, same_relay, write_frame,
};
use crate::{
    cli::LinkArgs,
    platform::{P5Observed, Scenario, dial_receipt, judge_5},
    receipt::{Evidence, ProofReceipt, ReceiptError, Secrets, write_receipts},
};

#[tokio::test(flavor = "multi_thread")]
async fn the_same_computer_scenario_passes_on_loopback() {
    let mut observed = P5Observed::new(
        "windows-x86_64".to_owned(),
        Scenario::SameComputer,
        RelayChoice::None,
        false,
        None,
    );

    same_computer(&mut observed).await.unwrap();

    let receipt = judge_5(&observed);
    assert!(receipt.passed, "{:?}", receipt.problem);
    assert_eq!(observed.path, Some(PathKind::Direct));
    assert!(observed.reconnected);
    for measured in [
        observed.connect_ms,
        observed.rtt_ms_p50,
        observed.throughput_mbps,
        observed.reconnect_ms,
    ] {
        assert!(measured.is_some_and(|value| value > 0.0), "{observed:?}");
    }
}

fn write_addr(path: &Path, addr: &LinkAddr) {
    fs::write(path, serde_json::to_string(addr).unwrap()).unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_listener_with_another_key_never_counts_as_reconnected() {
    let dir = tempfile::tempdir().unwrap();
    let to = dir.path().join("listen.json.addr.json");
    let first = Listener::start(loopback(generate_secret()).await.unwrap())
        .await
        .unwrap();
    write_addr(&to, &first.addr);
    let first_id = first.addr.id.clone();
    let args = LinkArgs {
        receipt: dir.path().join("dial.json"),
        scenario: "same-computer".to_owned(),
        relay: RelayChoice::None,
        relay_only: false,
        key_file: None,
        to: Some(to.clone()),
        firewall_prompt: None,
    };
    // Once the dialer has measured and pings the listener while it waits, the operator restarts
    // the listener without its key file: another key, so another ID, in the same address file.
    let measured = u64::try_from(PINGS + BULK_BYTES / BULK_FRAME).unwrap();
    let operator = async move {
        while first.stats.frames() <= measured {
            sleep(Duration::from_millis(50)).await;
        }
        let other = Listener::start(loopback(generate_secret()).await.unwrap())
            .await
            .unwrap();
        write_addr(&to, &other.addr);
        first.stop().await.unwrap();
        other
    };

    let (receipt, other) = tokio::join!(
        dial_receipt(&args, Scenario::SameComputer, Duration::from_secs(5)),
        operator
    );

    let other_id = other.addr.id.clone();
    let connections = other.stats.connections();
    other.stop().await.unwrap();
    assert_eq!(
        connections, 0,
        "the dialer connected to a listener with another ID"
    );
    assert!(!receipt.passed, "{receipt:?}");
    assert_eq!(receipt.evidence["reconnected"], Evidence::Flag(false));
    let problem = receipt.problem.as_deref().unwrap_or_default();
    assert!(problem.contains(&other_id), "{problem}");
    assert!(problem.contains(&first_id), "{problem}");
}

#[tokio::test]
async fn echoes_each_frame_until_the_dialer_is_done() {
    let (mut dialer, listener) = duplex(256 * 1024);
    let (mut reader, mut writer) = split(listener);
    let stats = Stats::default();
    let big = vec![7; 64 * 1024];

    let dialing = async {
        write_frame(&mut dialer, b"ping").await.unwrap();
        let echoed = read_frame(&mut dialer, MAX_FRAME).await.unwrap();
        assert_eq!(echoed.as_deref(), Some(&b"ping"[..]));
        write_frame(&mut dialer, &big).await.unwrap();
        assert_eq!(
            read_frame(&mut dialer, MAX_FRAME).await.unwrap(),
            Some(big.clone())
        );
        // An empty frame says that the dialer is done.
        write_frame(&mut dialer, b"").await.unwrap();
        assert_eq!(
            read_frame(&mut dialer, MAX_FRAME).await.unwrap(),
            Some(Vec::new())
        );
    };
    let (finished, ()) = tokio::join!(echo(&mut reader, &mut writer, &stats), dialing);

    assert!(finished.unwrap(), "the dialer said that it was done");
    assert_eq!(stats.frames(), 2);
    assert_eq!(stats.bytes(), 4 + 64 * 1024);
}

#[tokio::test]
async fn echo_ends_with_its_stream_and_refuses_oversized_frames() {
    let (mut dialer, listener) = duplex(4096);
    let (mut reader, mut writer) = split(listener);
    let stats = Stats::default();
    write_frame(&mut dialer, b"one").await.unwrap();
    dialer.shutdown().await.unwrap();

    let finished = echo(&mut reader, &mut writer, &stats).await.unwrap();

    assert!(
        !finished,
        "the stream ended without the dialer's empty frame"
    );
    let echoed = read_frame(&mut dialer, MAX_FRAME).await.unwrap();
    assert_eq!(echoed.as_deref(), Some(&b"one"[..]));
    assert_eq!(read_frame(&mut dialer, MAX_FRAME).await.unwrap(), None);

    let (mut dialer, listener) = duplex(4096);
    let (mut reader, mut writer) = split(listener);
    dialer.write_all(&u32::MAX.to_be_bytes()).await.unwrap();
    let refused = echo(&mut reader, &mut writer, &stats).await.unwrap_err();
    assert_eq!(refused.kind(), io::ErrorKind::InvalidData);
}

#[test]
fn tells_relays_apart_by_host_and_port() {
    // iroh writes a relay's host as a fully qualified name.
    assert!(same_relay(
        "https://relay.example.com",
        "https://relay.example.com./"
    ));
    assert!(same_relay(
        "https://Relay.Example.com:443/",
        "https://relay.example.com./"
    ));
    assert!(same_relay(
        "http://192.168.1.20:3340",
        "http://192.168.1.20:3340/"
    ));
    assert!(!same_relay(
        "http://192.168.1.20:3340",
        "http://192.168.1.20:3341/"
    ));
    assert!(!same_relay(
        "https://relay.example.com",
        "https://relay.example.org./"
    ));

    assert!(is_n0_relay("https://euc1-1.relay.n0.iroh.link./"));
    assert!(is_n0_relay("https://use1-1.relay.n0.iroh.link/"));
    assert!(!is_n0_relay("https://relay.example.com./"));
    assert!(!is_n0_relay("https://relay.n0.iroh.link.example.com/"));
}

#[test]
fn keeps_the_listeners_key_in_its_file() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("listener.key");
    let secrets = Secrets::default();

    let (created, was_created) = listener_key(&path, &secrets).unwrap();
    assert!(was_created);
    let saved = fs::read_to_string(&path).unwrap();
    assert_eq!(saved.trim(), hex::encode(created));
    assert_eq!(listener_key(&path, &secrets).unwrap(), (created, false));

    // The key is a secret of the run, so no receipt can hold it.
    let receipt = ProofReceipt {
        proof: 5,
        title: "iroh paths".to_owned(),
        passed: true,
        observed_at: "2026-11-29T13:18:31Z".to_owned(),
        platform: "windows-x86_64".to_owned(),
        evidence: BTreeMap::from([("seen".to_owned(), Evidence::Text(saved.clone()))]),
        problem: None,
    };
    let written = write_receipts(&dir.path().join("receipts.json"), &[receipt], &secrets);
    assert!(
        matches!(written, Err(ReceiptError::HoldsSecret { proof: 5 })),
        "{written:?}"
    );

    fs::write(&path, "not a key").unwrap();
    let refused = listener_key(&path, &secrets).unwrap_err().to_string();
    assert!(refused.contains("64 hex digits"), "{refused}");
    assert!(!refused.contains("not a key"), "{refused}");
}
