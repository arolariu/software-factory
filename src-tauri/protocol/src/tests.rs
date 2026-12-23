use serde_json::{Map, Value, json};

use super::{
    Action, Answer, Ended, ItemKind, MAX_LINE_BYTES, Message, Outcome, PageEvent, PipeMessage,
    PortalPath, Read, Reply, VERSION, WaitingItem, WindowRequest, read, write,
};

const CONTRACT: &str = include_str!("../../../src/shared/core/desktop.ts");
const SAMPLES: &str = include_str!("../../../src/shared/core/desktop.samples.json");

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

/// Adds a field to every object in the samples, and leaves out every field in turn.
fn takes_a_field_more_but_not_a_field_less<T: Message>(channel: &str) {
    let is_read =
        |message: &Value| matches!(read::<T>(message.to_string().as_bytes()), Read::Message(_));
    for sample in samples(channel, "current") {
        for place in ["", "/data", "/data/waiting/0"] {
            let Some(fields) = sample.pointer(place).and_then(Value::as_object) else {
                continue;
            };
            let mut longer = sample.clone();
            longer.pointer_mut(place).unwrap()["later"] = json!({ "any": ["thing"] });
            assert!(is_read(&longer), "{longer}");

            let optional = place == "/data" && sample["type"] == "settings.write";
            for name in fields.keys() {
                let mut shorter = sample.clone();
                let object = shorter.pointer_mut(place).unwrap().as_object_mut().unwrap();
                object.remove(name);
                assert_eq!(is_read(&shorter), optional, "{shorter}");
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

#[test]
fn has_the_same_numbers_as_typescript() {
    assert_eq!(VERSION, number_in_typescript("DESKTOP_MESSAGE_VERSION"));
    assert_eq!(
        MAX_LINE_BYTES as u64,
        number_in_typescript("DESKTOP_LINE_MAX_BYTES")
    );
}
