use std::{
    collections::BTreeMap,
    path::PathBuf,
    sync::{Arc, RwLock},
    time::Duration,
};

use factory_runner::token::SecretToken;
use serde_json::Value;
use tokio::sync::OnceCell;
use zeroize::Zeroizing;

use super::{ProofContext, github_client};
use crate::{
    device_flow::{
        FlowError, Grant,
        tests::{ScriptedGitHub, tokens},
    },
    receipt::{Evidence, ProofReceipt, ReceiptError, Secrets, write_receipts},
};

fn context(grant: Option<Grant>) -> ProofContext {
    ProofContext {
        engine: None,
        grant: Arc::new(RwLock::new(grant)),
        client_id: "Iv23liExample0001".to_owned(),
        http: github_client().unwrap(),
        repo: None,
        model: None,
        parallel: vec![3, 6, 9],
        data: PathBuf::new(),
        secrets: Secrets::default(),
        deadline: Duration::from_secs(75 * 60),
        log: Arc::new(|_: &str| {}),
        session_image: OnceCell::new(),
    }
}

fn receipt_holding(text: &str) -> ProofReceipt {
    ProofReceipt {
        proof: 2,
        title: "Token refresh".to_owned(),
        passed: true,
        observed_at: "2026-11-29T13:18:31Z".to_owned(),
        platform: "windows-x86_64/podman 5.6.1".to_owned(),
        evidence: BTreeMap::from([("seen".to_owned(), Evidence::Text(text.to_owned()))]),
        problem: None,
    }
}

#[tokio::test]
async fn refreshing_replaces_the_grant_and_remembers_its_tokens() {
    let ctx = context(Some(Grant {
        access: SecretToken::new("not-a-real-access-token".to_owned(), 28800),
        refresh: Zeroizing::new("not-a-real-refresh-token".to_owned()),
    }));
    let github = ScriptedGitHub::new([tokens(
        "not-a-real-access-token-2",
        "not-a-real-refresh-token-2",
    )]);

    let new = ctx.refresh_grant(&github).await.unwrap();

    assert_eq!(new.access.expose(), "not-a-real-access-token-2");
    let current = ctx.grant().unwrap();
    assert_eq!(current.access.expose(), "not-a-real-access-token-2");
    assert_eq!(current.refresh.as_str(), "not-a-real-refresh-token-2");
    let form = &github.posts()[0].1;
    assert!(
        form.contains(&(
            "refresh_token".to_owned(),
            "not-a-real-refresh-token".to_owned()
        )),
        "{form:?}"
    );
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("receipts.json");
    for token in ["not-a-real-access-token-2", "not-a-real-refresh-token-2"] {
        let error = write_receipts(&path, &[receipt_holding(token)], &ctx.secrets).unwrap_err();
        assert!(
            matches!(error, ReceiptError::HoldsSecret { proof: 2 }),
            "{error:?}"
        );
        assert!(!path.exists());
    }
}

#[tokio::test]
async fn refreshing_without_a_grant_fails() {
    let ctx = context(None);
    let github = ScriptedGitHub::new(Vec::<Value>::new());

    let result = ctx.refresh_grant(&github).await;

    assert!(matches!(result, Err(FlowError::NoGrant)), "{result:?}");
    assert!(github.posts().is_empty());
}
