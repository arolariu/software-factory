use std::fmt::Debug;

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json};

use super::{
    Action, Answer, Ended, ItemKind, MAX_LINE_BYTES, Message, Outcome, PageEvent, PipeMessage,
    PortalPath, Read, Reply, VERSION, WaitingItem, WindowRequest, read, write,
};

const CONTRACT: &str = include_str!("../../../src/shared/core/desktop.ts");
const SAMPLES: &str = include_str!("../../../src/shared/core/desktop.samples.test.json");

/// The fields that a message can leave out, each with its type. Every other field is required.
const OPTIONAL: [(&str, &str); 6] = [
    ("settings.write", "notifyWaiting"),
    ("settings.write", "notifyFailed"),
    ("settings.write", "notifyFinished"),
    ("settings.write", "startAtLogin"),
    ("settings.write", "keepAwake"),
    ("update", "reason"),
];

/// A message that a later version 1 could have. Its `note` can be missing. It's written as `null`
/// then, to show that what `read` takes doesn't depend on what `write` would make of it.
#[derive(Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", content = "data", rename_all = "camelCase")]
enum Later {
    Progress { percent: u32, note: Option<String> },
}

impl Message for Later {
    const TYPES: &'static [&'static str] = &["progress"];
}

fn samples(channel: &str, list: &str) -> Vec<Value> {
    let channels: Value = serde_json::from_str(SAMPLES).unwrap();
    channels[channel][list].as_array().unwrap().clone()
}

fn portal_path(path: &str) -> PortalPath {
    path.to_owned().try_into().unwrap()
}

/// A status with one waiting item.
fn status_with(item: Value) -> Value {
    json!({
        "v": 1, "type": "status", "data": {
            "signedIn": true, "waiting": [item], "waitingTotal": 1, "inProgress": 0,
            "localSessions": 0
        }
    })
}

/// The number that `desktop.ts` gives to one of its constants.
fn number_in_typescript(name: &str) -> u64 {
    let declaration = format!("export const {name} = ");
    CONTRACT
        .lines()
        .find_map(|line| line.strip_prefix(&declaration)?.strip_suffix(';'))
        .unwrap_or_else(|| panic!("desktop.ts doesn't define {name}"))
        .replace('_', "")
        .parse()
        .unwrap()
}

fn follows_the_samples<T: Message>(channel: &str) {
    for sample in samples(channel, "current") {
        let Read::Message(message) = read::<T>(sample.to_string().as_bytes()) else {
            panic!("{channel} can't read {sample}");
        };
        assert_eq!(
            serde_json::from_str::<Value>(&write(&message)).unwrap(),
            sample
        );
    }
    for later in samples(channel, "later") {
        let result = read::<T>(later["message"].to_string().as_bytes());
        match later["means"].as_str().unwrap() {
            "read" => assert!(matches!(result, Read::Message(_)), "{later}"),
            _ => assert!(
                matches!(result, Read::Unknown(name) if name == later["message"]["type"]),
                "{later}"
            ),
        }
    }
    for refused in samples(channel, "refused") {
        assert!(
            matches!(read::<T>(refused.to_string().as_bytes()), Read::Refused(_)),
            "{refused}"
        );
    }
    // The TypeScript tests need a sample of every type, so a type without one exists only here.
    for name in T::TYPES {
        let mut current = samples(channel, "current").into_iter();
        assert!(
            current.any(|sample| sample["type"] == *name),
            "no {channel} sample is a {name}"
        );
    }
}

/// Every object in a message, the message itself included, after the JSON pointer to it.
fn objects(message: &Value) -> Vec<(String, &Map<String, Value>)> {
    let mut found = Vec::new();
    let mut places = vec![String::new()];
    while let Some(place) = places.pop() {
        match message.pointer(&place).unwrap() {
            Value::Object(fields) => {
                places.extend(fields.keys().map(|name| format!("{place}/{name}")));
                found.push((place, fields));
            }
            Value::Array(entries) => {
                places.extend((0..entries.len()).map(|index| format!("{place}/{index}")));
            }
            _ => {}
        }
    }
    found
}

/// What `write` makes of a message, or nothing if `read` doesn't take it.
fn rewritten<T: Message>(message: &Value) -> Option<Value> {
    match read::<T>(message.to_string().as_bytes()) {
        Read::Message(known) => Some(serde_json::from_str(&write(&known)).unwrap()),
        _ => None,
    }
}

/// Adds a field to every object in the samples, and leaves out every field in turn. What can still
/// be read has to come back without the added field, and without anything for the missing one.
fn takes_a_field_more_but_not_a_field_less<T: Message>(channel: &str) {
    for sample in samples(channel, "current") {
        let message_type = sample["type"].as_str().unwrap();
        for (place, fields) in objects(&sample) {
            let mut longer = sample.clone();
            longer.pointer_mut(&place).unwrap()["later"] = json!({ "any": ["thing"] });
            assert_eq!(rewritten::<T>(&longer).as_ref(), Some(&sample), "{longer}");

            for name in fields.keys() {
                let mut shorter = sample.clone();
                let object = shorter.pointer_mut(&place).and_then(Value::as_object_mut);
                object.unwrap().remove(name);
                let optional = OPTIONAL.contains(&(message_type, name));
                let expected = optional.then(|| shorter.clone());
                assert_eq!(rewritten::<T>(&shorter), expected, "without {place}/{name}");
            }
        }
    }
}

#[test]
fn follows_every_sample() {
    follows_the_samples::<PipeMessage>("pipe");
    follows_the_samples::<Action>("action");
    follows_the_samples::<WindowRequest>("window");
    follows_the_samples::<Reply>("reply");
    follows_the_samples::<PageEvent>("page");
    follows_the_samples::<Answer>("answer");
    let channels: Map<String, Value> = serde_json::from_str(SAMPLES).unwrap();
    assert_eq!(channels.len(), 6, "a channel has no type here");
}

#[test]
fn ignores_an_unknown_field_and_refuses_a_missing_one() {
    takes_a_field_more_but_not_a_field_less::<PipeMessage>("pipe");
    takes_a_field_more_but_not_a_field_less::<Action>("action");
    takes_a_field_more_but_not_a_field_less::<WindowRequest>("window");
    takes_a_field_more_but_not_a_field_less::<Reply>("reply");
    takes_a_field_more_but_not_a_field_less::<PageEvent>("page");
    takes_a_field_more_but_not_a_field_less::<Answer>("answer");
}

#[test]
fn reads_a_message_without_an_optional_field() {
    let progress = br#"{"v":1,"type":"progress","data":{"percent":40}}"#;
    let known = Later::Progress {
        percent: 40,
        note: None,
    };
    assert_eq!(read(progress), Read::Message(known));
}

#[test]
fn refuses_text_that_is_not_a_message() {
    for bytes in [&b""[..], b"not json", b"\xff\xfe", b"[]", b"null"] {
        assert!(matches!(read::<PipeMessage>(bytes), Read::Refused(_)));
    }
}

#[test]
fn refuses_shapes_that_only_serde_accepts() {
    // The fields of `WaitingItem` in order, without their names.
    let item = json!([
        "run:3f:plan",
        "run",
        true,
        "Plan approval",
        "Fix login timeout",
        "acme/web-portal #214",
        "/runs/3f#pending-plan",
        "/overview"
    ]);
    let refused = "data doesn't fit its type";
    let status = status_with(item).to_string();
    assert_eq!(
        read::<PipeMessage>(status.as_bytes()),
        Read::Refused(refused)
    );
    // `logs` is the fourth target, counted from zero.
    let reveal = br#"{"v":1,"type":"reveal","data":{"target":3}}"#;
    assert_eq!(read::<Action>(reveal), Read::Refused(refused));
    let zoom = br#"{"v":1,"type":"zoom","data":{"step":{"in":null}}}"#;
    assert_eq!(read::<WindowRequest>(zoom), Read::Refused(refused));
}

#[test]
fn says_why_it_refuses_a_message() {
    for (message, reason) in [
        (r#"[1,"quit",{}]"#, "not a JSON object"),
        // Another version can have another outer shape.
        (r#"{"v":2,"kind":"quit"}"#, "unsupported version"),
        (r#"{"v":1,"data":{}}"#, "no type"),
        (r#"{"v":1,"type":"quit"}"#, "no data object"),
        (r#"{"v":1,"type":"quit","data":[]}"#, "no data object"),
        (
            r#"{"v":1,"type":"zoom","data":{"step":"up"}}"#,
            "data doesn't fit its type",
        ),
    ] {
        assert_eq!(
            read::<WindowRequest>(message.as_bytes()),
            Read::Refused(reason),
            "{message}"
        );
    }
}

#[test]
fn an_unknown_kind_keeps_its_texts_and_links() {
    let status = status_with(json!({
        "id": "review:198", "kind": "review", "decision": true, "label": "Review requested",
        "title": "Add CSV export", "place": "acme/web-portal #198", "href": "/pull-requests/198",
        "listHref": "/pull-requests"
    }));
    let Read::Message(PipeMessage::Status(status)) = read(status.to_string().as_bytes()) else {
        panic!("can't read an item of an unknown kind");
    };
    assert_eq!(
        status.waiting,
        [WaitingItem {
            id: "review:198".into(),
            kind: ItemKind::Other,
            decision: true,
            label: "Review requested".into(),
            title: "Add CSV export".into(),
            place: "acme/web-portal #198".into(),
            href: portal_path("/pull-requests/198"),
            list_href: portal_path("/pull-requests"),
        }]
    );
}

#[test]
fn an_unknown_outcome_reads_as_finished() {
    let ended = json!({
        "v": 1, "type": "ended", "data": {
            "id": "job:c1:daily:6", "kind": "job", "outcome": "skipped", "label": "Job skipped",
            "title": "Daily groomer", "place": "acme/web-portal", "href": "/jobs?job=c1%3Adaily"
        }
    });
    assert_eq!(
        read(ended.to_string().as_bytes()),
        Read::Message(PipeMessage::Ended(Ended {
            id: "job:c1:daily:6".into(),
            kind: ItemKind::Job,
            outcome: Outcome::Finished,
            label: "Job skipped".into(),
            title: "Daily groomer".into(),
            place: "acme/web-portal".into(),
            href: portal_path("/jobs?job=c1%3Adaily"),
        }))
    );
}

#[test]
fn writes_the_version_the_type_and_the_data_in_that_order() {
    let open = PageEvent::Open {
        href: portal_path("/runs/3f#pending-plan"),
    };
    assert_eq!(
        write(&open),
        r#"{"v":1,"type":"open","data":{"href":"/runs/3f#pending-plan"}}"#
    );
}

#[test]
fn a_portal_path_has_one_leading_slash_and_no_control_characters() {
    let long = format!("/{}", "x".repeat(2_000));
    for path in ["/", "/runs/3f#pending-plan", "/résumé 1", "/a//b\\c", &long] {
        assert_eq!(
            PortalPath::try_from(path.to_owned()).unwrap().as_str(),
            path
        );
    }
    for path in [
        "",
        "runs/3f",
        " /runs/3f",
        "//evil.example",
        "/\\evil.example",
        "/\t/evil.example",
        "/runs/3f\n",
        "/\u{7f}",
        "/\u{85}",
    ] {
        let result = PortalPath::try_from(path.to_owned());
        assert_eq!(result, Err("not a path on the portal"), "{path:?}");
    }
}

/// Every text in this part of a sample.
fn texts(value: &Value) -> Vec<&str> {
    match value {
        Value::String(text) => vec![text],
        Value::Array(entries) => entries.iter().flat_map(texts).collect(),
        Value::Object(fields) => fields.values().flat_map(texts).collect(),
        _ => Vec::new(),
    }
}

/// The texts of this channel's samples that `{:?}` shows.
fn texts_in_debug_output<T: Message + Debug>(channel: &str) -> Vec<String> {
    let later = samples(channel, "later").into_iter();
    let later = later.map(|later| later["message"].clone());
    let mut found = Vec::new();
    for sample in samples(channel, "current").into_iter().chain(later) {
        if let Read::Message(message) = read::<T>(sample.to_string().as_bytes()) {
            let output = format!("{message:?}");
            for text in texts(&sample["data"]) {
                // It can also be there with its quotes and backslashes escaped.
                if output.contains(text) || output.contains(&format!("{text:?}")) {
                    found.push(format!("{channel}: {text}"));
                }
            }
        }
    }
    found
}

#[test]
fn debug_output_shows_none_of_a_messages_texts() {
    let found = [
        texts_in_debug_output::<PipeMessage>("pipe"),
        texts_in_debug_output::<Action>("action"),
        texts_in_debug_output::<WindowRequest>("window"),
        texts_in_debug_output::<Reply>("reply"),
        texts_in_debug_output::<PageEvent>("page"),
        texts_in_debug_output::<Answer>("answer"),
    ]
    .concat();
    assert!(found.is_empty(), "{found:#?}");
}

#[test]
fn debug_output_shows_types_and_counts() {
    let samples = samples("pipe", "current");
    let item = samples
        .iter()
        .find_map(|sample| sample.pointer("/data/waiting/0"));
    let ended = samples.iter().find(|sample| sample["type"] == "ended");
    let output = |message: &Value| match read::<PipeMessage>(message.to_string().as_bytes()) {
        Read::Message(message) => format!("{message:?}"),
        _ => panic!("can't read {message}"),
    };
    assert_eq!(
        output(&status_with(item.unwrap().clone())),
        "Status(Status { signed_in: true, waiting: [WaitingItem { kind: Run, decision: true, .. }], \
         waiting_total: 1, in_progress: 0, local_sessions: 0, .. })"
    );
    assert_eq!(
        output(ended.unwrap()),
        "Ended(Ended { kind: Run, outcome: Failed, .. })"
    );
    assert_eq!(format!("{:?}", portal_path("/runs/3f")), "PortalPath(..)");
}

#[test]
fn has_the_same_numbers_as_typescript() {
    assert_eq!(VERSION, number_in_typescript("DESKTOP_MESSAGE_VERSION"));
    assert_eq!(
        MAX_LINE_BYTES as u64,
        number_in_typescript("DESKTOP_LINE_MAX_BYTES")
    );
}
