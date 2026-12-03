use std::path::PathBuf;

use factory_link::RelayChoice;

use super::{Command, LinkArgs, RepoRef, RunArgs, UsageError, parse};

fn parse_line(line: &str) -> Result<Command, UsageError> {
    let args: Vec<String> = line.split_whitespace().map(str::to_owned).collect();
    parse(&args)
}

fn run_args(line: &str) -> Result<RunArgs, UsageError> {
    match parse_line(line)? {
        Command::Run(args) => Ok(args),
        other => panic!("{line} gave {other:?}"),
    }
}

#[test]
fn parses_proof_lists() {
    let proofs = |list: &str| {
        let line = format!(
            "run --receipt r.json --repo https://github.com/octo-org/disposable --proofs {list}"
        );
        run_args(&line).map(|args| args.proofs)
    };

    assert_eq!(proofs("1,4,9").unwrap(), [1, 4, 9]);
    assert_eq!(proofs("all").unwrap(), [1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    for wrong in ["11", "0", "1,,4", "4,4", "x"] {
        let error = proofs(wrong).unwrap_err();
        assert_eq!(error.exit_code(), 2, "{wrong}");
    }
}

#[test]
fn requires_a_github_repository_url() {
    let repo = |url: &str| {
        run_args(&format!("run --receipt r.json --proofs 8 --repo {url}")).map(|args| args.repo)
    };

    assert_eq!(
        repo("https://github.com/octo-org/disposable.repo_1").unwrap(),
        Some(RepoRef {
            owner: "octo-org".to_owned(),
            name: "disposable.repo_1".to_owned(),
        })
    );
    for wrong in [
        "https://gitlab.com/a/b",
        "http://github.com/a/b",
        "github.com/a/b",
        "https://github.com/a",
        "https://github.com/a/b/c",
        "https://github.com/-a/b",
        "https://github.com/a/..",
    ] {
        assert!(repo(wrong).is_err(), "{wrong}");
    }
}

#[test]
fn only_proof_8_needs_a_repository() {
    assert!(run_args("run --receipt r.json --proofs 1,8").is_err());
    assert_eq!(
        run_args("run --receipt r.json --proofs 1,2,3,4,5,6,7,9,10")
            .unwrap()
            .repo,
        None
    );
}

#[test]
fn parses_the_other_run_options() {
    assert_eq!(
        run_args(
            "run --proofs 7,6 --receipt receipts/today.json --model gpt-test --parallel 2,4 \
             --engine npipe:////./pipe/docker_engine"
        )
        .unwrap(),
        RunArgs {
            proofs: vec![7, 6],
            receipt: PathBuf::from("receipts/today.json"),
            repo: None,
            model: Some("gpt-test".to_owned()),
            parallel: vec![2, 4],
            engine: Some("npipe:////./pipe/docker_engine".to_owned()),
        }
    );
    let defaults = run_args("run --proofs 7 --receipt r.json").unwrap();
    assert_eq!(
        (defaults.parallel, defaults.model, defaults.engine),
        (vec![3, 6, 9], None, None)
    );
    for wrong in ["0", "3,3", "6,3", "3,,6"] {
        assert!(
            run_args(&format!(
                "run --proofs 7 --receipt r.json --parallel {wrong}"
            ))
            .is_err(),
            "{wrong}"
        );
    }
}

#[test]
fn link_dial_needs_an_address() {
    assert!(parse_line("link-dial --receipt d.json --scenario lan").is_err());

    assert_eq!(
        parse_line(
            "link-dial --receipt d.json --scenario relay-self-hosted --to l.json.addr.json \
             --relay https://relay.example.com --relay-only --firewall-prompt no"
        )
        .unwrap(),
        Command::LinkDial(LinkArgs {
            receipt: PathBuf::from("d.json"),
            scenario: "relay-self-hosted".to_owned(),
            relay: RelayChoice::Url("https://relay.example.com".to_owned()),
            relay_only: true,
            key_file: None,
            to: Some(PathBuf::from("l.json.addr.json")),
            firewall_prompt: Some(false),
        })
    );
}

#[test]
fn link_listen_takes_a_key_file_and_a_known_scenario() {
    assert_eq!(
        parse_line("link-listen --receipt l.json --scenario lan --key-file listener.key").unwrap(),
        Command::LinkListen(LinkArgs {
            receipt: PathBuf::from("l.json"),
            scenario: "lan".to_owned(),
            relay: RelayChoice::N0,
            relay_only: false,
            key_file: Some(PathBuf::from("listener.key")),
            to: None,
            firewall_prompt: None,
        })
    );
    assert!(parse_line("link-listen --receipt l.json --scenario moon").is_err());
    assert!(parse_line("link-listen --receipt l.json --scenario lan --to a.json").is_err());
    assert!(parse_line("link-listen --receipt l.json --scenario lan --relay nearby").is_err());
}
