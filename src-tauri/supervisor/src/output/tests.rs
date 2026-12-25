use std::{cell::RefCell, io::BufReader, time::Duration};

use factory_desktop_protocol::{Ended, PortalPath, Status, WaitingItem};

use super::*;
use crate::{
    Patience,
    readiness::{StartupLine, read_first_status, read_startup_line},
    wait_for_status,
};
/// A server's first status, while nobody is signed in.
pub(crate) const STATUS: &str = r#"{"v":1,"type":"status","data":{"signedIn":false,"waiting":[],"waitingTotal":0,"inProgress":0,"localSessions":0}}"#;
pub(crate) const ENDED: &str = r#"{"v":1,"type":"ended","data":{"id":"run:9c","kind":"run","outcome":"failed","label":"Run failed","title":"Secret title","place":"acme/web-portal #198","href":"/runs/9c"}}"#;

#[test]
fn keeps_the_line_that_follows_ready() {
    let text = format!("ready 4321\n{STATUS}\n");
    let mut pipe = BufReader::new(text.as_bytes());
    let ready = read_startup_line(&mut pipe).unwrap();
    assert_eq!(ready, StartupLine::Ready(4321));
    assert!(matches!(
        read_first_status(&mut pipe).unwrap(),
        PipeMessage::Status(_)
    ));
}

/// A status that takes this many bytes. Spaces after a message don't change it.
fn long_status(length: usize) -> String {
    format!("{STATUS}{}", " ".repeat(length - STATUS.len()))
}

#[test]
fn a_start_without_a_version_1_status_fails() {
    let too_long = long_status(MAX_LINE_BYTES) + "\n";
    let too_late = format!("{ENDED}\n{STATUS}\n");
    for line in [
        "hello\n",
        "{\"v\":2,\"type\":\"status\",\"data\":{}}\n",
        ENDED,
        "{\"v\":1,\"type\":\"status\",\"data\":{}}\n",
        "{\"v\":1,\"type\":\"metrics\",\"data\":{}}\n",
        "error startup\n",
        "\n",
        &too_long,
        &too_late,
    ] {
        let error = read_first_status(&mut line.as_bytes()).unwrap_err();
        assert!(
            error.to_string().contains("Invalid desktop readiness"),
            "{line}"
        );
    }
}

#[test]
fn a_pipe_that_ends_before_the_first_status_has_no_wrong_line() {
    // The second one ended in the middle of its status.
    for output in ["", &STATUS[..STATUS.len() - 1]] {
        let error = read_first_status(output.as_bytes()).unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::UnexpectedEof, "{output}");
    }
}

#[test]
fn a_server_that_sends_no_whole_line_after_ready_is_not_this_apps() {
    let half = &STATUS[..STATUS.len() / 2];
    let endless = "x".repeat(2 * MAX_LINE_BYTES);
    for sent in ["", half, &endless] {
        // Nothing comes after it, but the pipe stays open.
        let (silence, _open) = io::pipe().unwrap();
        let output = BufReader::new(io::Cursor::new(sent.to_owned()).chain(silence));
        let lines = logged_by(|| {
            let patience = Patience {
                limit: Duration::from_millis(1),
                is_cancelled: &|| false,
            };
            let error = wait_for_status(output, patience).err().unwrap();
            assert_eq!(error.kind(), io::ErrorKind::InvalidData);
            assert!(error.to_string().contains("Invalid desktop readiness"));
        });
        assert_eq!(
            lines,
            ["WARN The server has to begin with a status, but it didn't: no whole line came."]
        );
    }
}

/// Every message in this output.
fn messages(output: &str) -> Vec<PipeMessage> {
    messages_in(output.as_bytes())
}

pub(crate) fn messages_in(output: impl BufRead) -> Vec<PipeMessage> {
    let mut messages = Vec::new();
    read_messages(output, |message| messages.push(message));
    messages
}

/// A message of a type that isn't known here. The name is already written as JSON.
fn unknown(name: &str) -> String {
    format!("{{\"v\":1,\"type\":\"{name}\",\"data\":{{}}}}\n")
}

fn portal_path(path: &str) -> PortalPath {
    path.to_owned().try_into().unwrap()
}

pub(crate) fn status_with(title: &str, waiting_total: u32) -> PipeMessage {
    PipeMessage::Status(Status {
        signed_in: true,
        waiting: vec![WaitingItem {
            id: "run:3f:plan".into(),
            kind: ItemKind::Run,
            decision: true,
            label: "Plan approval".into(),
            title: title.into(),
            place: "acme/web-portal #214".into(),
            href: portal_path("/runs/3f#pending-plan"),
            list_href: portal_path("/overview"),
        }],
        waiting_total,
        in_progress: 1,
        local_sessions: 0,
    })
}

fn ended(kind: ItemKind, outcome: Outcome, title: &str) -> PipeMessage {
    PipeMessage::Ended(Ended {
        id: "run:9c".into(),
        kind,
        outcome,
        label: "Run failed".into(),
        title: title.into(),
        place: "acme/web-portal #198".into(),
        href: portal_path("/runs/9c"),
    })
}

fn ended_with(title: &str) -> PipeMessage {
    ended(ItemKind::Run, Outcome::Failed, title)
}

#[test]
fn skips_what_it_cannot_read_and_carries_on() {
    let long = "x".repeat(MAX_LINE_BYTES + 1);
    let text =
        format!("not json\n{long}\n{{\"v\":1,\"type\":\"metrics\",\"data\":{{}}}}\n{STATUS}\n");
    assert_eq!(messages(&text).len(), 1);
}

#[test]
fn a_line_can_be_as_long_as_the_contract_allows() {
    // The limit includes the line break.
    let longest = long_status(MAX_LINE_BYTES - 1);
    assert_eq!(messages(&format!("{longest}\n{ENDED}\n")).len(), 2);
    let one_byte_more = messages(&format!("{longest} \n{ENDED}\n"));
    assert!(matches!(one_byte_more[..], [PipeMessage::Ended(_)]));
}

#[test]
fn a_line_far_beyond_the_limit_is_still_one_line() {
    // Its end would pass for a message.
    let output = io::repeat(b'x')
        .take(64 * MAX_LINE_BYTES as u64)
        .chain(io::Cursor::new(format!("{STATUS}\n{ENDED}\n")));
    let read = messages_in(BufReader::new(output));
    assert!(matches!(read[..], [PipeMessage::Ended(_)]));
}

#[test]
fn the_last_line_needs_no_line_break() {
    assert_eq!(messages(&format!("{ENDED}\n{STATUS}")).len(), 2);
    // Its server ended in the middle of it.
    let cut_off = &STATUS[..STATUS.len() - 1];
    assert_eq!(messages(&format!("{ENDED}\n{cut_off}")).len(), 1);
    for length in [MAX_LINE_BYTES - 1, MAX_LINE_BYTES, MAX_LINE_BYTES + 1] {
        let endless = "x".repeat(length);
        assert_eq!(messages(&format!("{ENDED}\n{endless}")).len(), 1);
    }
}

#[test]
fn bytes_that_are_not_text_are_one_skipped_line() {
    let (before, after) = ENDED.split_once("Secret").unwrap();
    let broken_title = [before.as_bytes(), b"\xff", after.as_bytes()].concat();
    let output = [
        b"\xff\xfe".as_slice(),
        ENDED.as_bytes(),
        &broken_title,
        STATUS.as_bytes(),
    ]
    .join(&b'\n');
    let read = messages_in(output.as_slice());
    assert!(matches!(
        read[..],
        [PipeMessage::Ended(_), PipeMessage::Status(_)]
    ));
}

#[test]
fn the_log_never_holds_a_title() {
    assert_eq!(
        describe(&status_with("Secret title", 3)),
        "status: 3 waiting, 1 in progress, 0 local sessions"
    );
    assert_eq!(describe(&ended_with("Secret title")), "ended: run failed");
}

#[test]
fn describes_an_ending_by_its_kind_and_outcome() {
    for (kind, outcome, expected) in [
        (ItemKind::Job, Outcome::Finished, "ended: job finished"),
        (
            ItemKind::Discussion,
            Outcome::Finished,
            "ended: discussion finished",
        ),
        // A kind that isn't known here.
        (ItemKind::Other, Outcome::Failed, "ended: something failed"),
    ] {
        assert_eq!(describe(&ended(kind, outcome, "Secret title")), expected);
    }
}

thread_local! {
    static LOG: RefCell<Vec<String>> = const { RefCell::new(Vec::new()) };
}

/// Keeps what's logged apart by thread, so each test finds only its own.
struct Recorder;

impl log::Log for Recorder {
    fn enabled(&self, _: &log::Metadata) -> bool {
        true
    }

    fn log(&self, record: &log::Record) {
        let line = format!("{} {}", record.level(), record.args());
        LOG.with_borrow_mut(|lines| lines.push(line));
    }

    fn flush(&self) {}
}

/// What the log says about this output.
fn logged(output: &str) -> Vec<String> {
    logged_by(|| {
        messages(output);
    })
}

fn logged_by(act: impl FnOnce()) -> Vec<String> {
    // Another test may have set it already.
    let _ = log::set_logger(&Recorder);
    log::set_max_level(log::LevelFilter::Info);
    LOG.take();
    act();
    LOG.take()
}

#[test]
fn the_log_says_why_a_line_was_skipped_but_not_what_was_in_it() {
    let long = "Secret title".repeat(MAX_LINE_BYTES);
    let cut_off = &ENDED[..ENDED.len() - 1];
    let output = format!(
        "{STATUS}\n{ENDED}\nSecret title\n{long}\n{{\"v\":2,\"title\":\"Secret title\"}}\n{cut_off}"
    );
    assert_eq!(
        logged(&output),
        [
            "WARN The app skipped a line from the server: not a JSON object (1 so far).",
            "WARN The app skipped a line from the server: too long (2 so far).",
            "WARN The app skipped a line from the server: unsupported version (3 so far).",
            "WARN The app skipped a line from the server: cut off (4 so far).",
        ]
    );
}

#[test]
fn the_log_says_what_came_instead_of_the_first_status() {
    for (line, reason) in [
        ("Secret title\n", "not a JSON object"),
        ("{\"v\":2}\n", "unsupported version"),
        (ENDED, "another message"),
    ] {
        let lines = logged_by(|| {
            read_first_status(line.as_bytes()).unwrap_err();
        });
        let expected =
            format!("WARN The server has to begin with a status, but it didn't: {reason}.");
        assert_eq!(lines, [expected]);
    }
    // An end has nothing to do with the installation.
    assert!(logged_by(|| assert!(read_first_status(&b""[..]).is_err())).is_empty());
}

#[test]
fn the_log_names_an_unknown_type_once_per_start_escaped_and_short() {
    let long = "x".repeat(100_000);
    let output = [
        unknown("metrics"),
        unknown("metrics"),
        unknown(r"a\n\u202e\u00e9"),
        unknown(&long),
    ]
    .concat();
    let line = |name: &str| {
        format!(
            "WARN The app skipped a message from the server: it doesn't know the type \"{name}\"."
        )
    };
    for _start in ["first", "second"] {
        assert_eq!(
            logged(&output),
            [
                line("metrics"),
                line(r"a\n\u{202e}\u{e9}"),
                line(&long[..64])
            ]
        );
    }
}

#[test]
fn a_server_that_sends_only_garbage_does_not_fill_the_log() {
    let lines = logged(&"garbage\n".repeat(1_000));
    // The first ten, the 100th and the 1,000th.
    assert_eq!(lines.len(), 12, "{lines:#?}");
    assert!(lines[9].contains("(10 so far)"), "{lines:#?}");
    assert!(lines[11].contains("(1000 so far)"), "{lines:#?}");

    let new_types: String = (0..1_000).map(|n| unknown(&n.to_string())).collect();
    assert_eq!(logged(&new_types).len(), 10);
}
