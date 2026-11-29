use std::{env, path::PathBuf};

use super::{PathError, resolve_data_dir, session_paths};

#[test]
fn session_paths_stay_inside_the_data_dir() {
    let data = env::temp_dir().join("factory-runner");
    let too_long = "a".repeat(129);
    for id in [
        "../x",
        "a/b",
        r"a\b",
        "",
        ".x",
        "-x",
        "a.",
        "x-",
        too_long.as_str(),
        // Windows device names, with or without an extension.
        "nul",
        "COM1",
        "con.txt",
        "Lpt9.tar.gz",
    ] {
        let rejected = session_paths(&data, id);
        assert!(
            matches!(&rejected, Err(PathError::InvalidSessionId(named)) if named == id),
            "{id:?} gave {rejected:?}"
        );
    }

    let longest = format!("A{}", "z._-9".repeat(25)) + "ab";
    assert_eq!(longest.len(), 128);
    for id in ["a", "a.b", "console", "COM10", longest.as_str()] {
        assert!(session_paths(&data, id).is_ok(), "{id:?} was rejected");
    }

    let id = "8f14e45f-ceea-467a-9575-0b5e3d5e2a0b";
    let paths = session_paths(&data, id).unwrap();
    let root = data.join("sessions").join(id);
    assert_eq!(paths.root, root);
    assert_eq!(paths.checkout, root.join("checkout"));
    assert_eq!(paths.loadout, root.join("loadout"));
    assert_eq!(paths.copilot_home, root.join("copilot-home"));
    assert_eq!(paths.push_repo, root.join("push.git"));
}

#[test]
fn rejects_a_relative_override() {
    let default = env::temp_dir().join("factory-runner");
    assert!(matches!(
        resolve_data_dir(Some(PathBuf::from("relative/data")), Some(default.clone())),
        Err(PathError::RelativeOverride(_))
    ));

    let chosen = env::temp_dir().join("chosen");
    assert_eq!(
        resolve_data_dir(Some(chosen.clone()), Some(default.clone())).unwrap(),
        chosen
    );
    assert_eq!(
        resolve_data_dir(None, Some(default.clone())).unwrap(),
        default
    );
    assert!(matches!(
        resolve_data_dir(None, None),
        Err(PathError::NoDataDir)
    ));
}
