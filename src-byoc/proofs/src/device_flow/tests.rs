use std::{collections::VecDeque, sync::Mutex, time::Duration};

use async_trait::async_trait;
use factory_runner::token::SecretToken;
use serde_json::{Value, json};
use zeroize::Zeroizing;

use super::{
    DEVICE_CODE_URL, FlowError, FormPost, Grant, Sleeper, TOKEN_URL, authorize, is_app_client_id,
    refresh,
};

const CLIENT_ID: &str = "Iv23liExample0001";
/// GitHub's documentation's example device code.
const DEVICE_CODE: &str = "3584d83530557fdd1f46af8289938c8ef79f9dc5";

/// A post: the URL, and the form's fields in order.
pub(crate) type Post = (String, Vec<(String, String)>);

/// GitHub, answering each post with the next answer in its script. The context's tests use it too.
pub(crate) struct ScriptedGitHub {
    answers: Mutex<VecDeque<Value>>,
    posts: Mutex<Vec<Post>>,
}

impl ScriptedGitHub {
    pub(crate) fn new(answers: impl IntoIterator<Item = Value>) -> Self {
        ScriptedGitHub {
            answers: Mutex::new(answers.into_iter().collect()),
            posts: Mutex::new(Vec::new()),
        }
    }

    pub(crate) fn posts(&self) -> Vec<Post> {
        self.posts.lock().unwrap().clone()
    }
}

#[async_trait]
impl FormPost for ScriptedGitHub {
    async fn post(&self, url: &str, form: &[(&str, &str)]) -> Result<Value, FlowError> {
        self.posts
            .lock()
            .unwrap()
            .push((url.to_owned(), fields(form)));
        let answer = self.answers.lock().unwrap().pop_front();
        Ok(answer.expect("the script has an answer for every post"))
    }
}

/// Records each sleep instead of sleeping.
#[derive(Default)]
struct RecordingSleeper(Mutex<Vec<Duration>>);

impl RecordingSleeper {
    fn slept(&self) -> Vec<Duration> {
        self.0.lock().unwrap().clone()
    }
}

#[async_trait]
impl Sleeper for RecordingSleeper {
    async fn sleep(&self, duration: Duration) {
        self.0.lock().unwrap().push(duration);
    }
}

fn fields(form: &[(&str, &str)]) -> Vec<(String, String)> {
    form.iter()
        .map(|&(name, value)| (name.to_owned(), value.to_owned()))
        .collect()
}

/// GitHub's answer to a device code request, as its documentation shows it.
fn device_code() -> Value {
    json!({
        "device_code": DEVICE_CODE,
        "user_code": "WDJB-MJHT",
        "verification_uri": "https://github.com/login/device",
        "expires_in": 900,
        "interval": 5
    })
}

fn oauth_error(code: &str) -> Value {
    json!({
        "error": code,
        "error_description": "An error, as GitHub describes it.",
        "error_uri": "https://docs.github.com/developers/apps/troubleshooting-oauth-app-access-token-request-errors"
    })
}

/// GitHub's answer with a GitHub App user token.
pub(crate) fn tokens(access: &str, refresh: &str) -> Value {
    json!({
        "access_token": access,
        "expires_in": 28800,
        "refresh_token": refresh,
        "refresh_token_expires_in": 15897600,
        "scope": "",
        "token_type": "bearer"
    })
}

fn device_code_poll() -> Post {
    (
        TOKEN_URL.to_owned(),
        fields(&[
            ("client_id", CLIENT_ID),
            ("device_code", DEVICE_CODE),
            ("grant_type", "urn:ietf:params:oauth:grant-type:device_code"),
        ]),
    )
}

#[tokio::test]
async fn authorize_polls_until_approved_and_honors_slow_down() {
    let github = ScriptedGitHub::new([
        device_code(),
        oauth_error("authorization_pending"),
        oauth_error("slow_down"),
        tokens("not-a-real-access-token", "not-a-real-refresh-token"),
    ]);
    let sleeper = RecordingSleeper::default();
    let shown = Mutex::new(Vec::new());

    let grant = authorize(&github, &sleeper, CLIENT_ID, &|line: &str| {
        shown.lock().unwrap().push(line.to_owned());
    })
    .await
    .unwrap();

    assert_eq!(grant.access.expose(), "not-a-real-access-token");
    assert_eq!(grant.access.expires_in_secs, 28800);
    assert_eq!(grant.refresh.as_str(), "not-a-real-refresh-token");
    assert_eq!(
        sleeper.slept(),
        [Duration::from_secs(5), Duration::from_secs(10)]
    );
    let poll = device_code_poll();
    assert_eq!(
        github.posts(),
        [
            (
                DEVICE_CODE_URL.to_owned(),
                fields(&[("client_id", CLIENT_ID)])
            ),
            poll.clone(),
            poll.clone(),
            poll,
        ]
    );
    let shown = shown.into_inner().unwrap().concat();
    assert!(
        shown.contains("https://github.com/login/device") && shown.contains("WDJB-MJHT"),
        "{shown}"
    );
    assert!(!shown.contains(DEVICE_CODE), "{shown}");
}

#[tokio::test]
async fn authorize_reports_denial() {
    let github = ScriptedGitHub::new([
        device_code(),
        oauth_error("authorization_pending"),
        oauth_error("access_denied"),
    ]);

    let result = authorize(
        &github,
        &RecordingSleeper::default(),
        CLIENT_ID,
        &|_: &str| {},
    )
    .await;

    assert!(matches!(result, Err(FlowError::Denied)), "{result:?}");
    assert_eq!(github.posts().len(), 3);
}

#[tokio::test]
async fn authorize_reports_expiry() {
    let github = ScriptedGitHub::new([device_code(), oauth_error("expired_token")]);

    let result = authorize(
        &github,
        &RecordingSleeper::default(),
        CLIENT_ID,
        &|_: &str| {},
    )
    .await;

    assert!(matches!(result, Err(FlowError::Expired)), "{result:?}");
}

#[tokio::test]
async fn authorize_explains_missing_expires_in() {
    let github = ScriptedGitHub::new([
        device_code(),
        json!({
            "access_token": "not-a-real-access-token",
            "scope": "",
            "token_type": "bearer"
        }),
    ]);

    let result = authorize(
        &github,
        &RecordingSleeper::default(),
        CLIENT_ID,
        &|_: &str| {},
    )
    .await;

    assert!(
        matches!(
            &result,
            Err(FlowError::Unexpected(message))
                if message.contains("expires_in") && message.contains("expiring user")
        ),
        "{result:?}"
    );
}

#[tokio::test]
async fn refresh_sends_no_client_secret() {
    let github = ScriptedGitHub::new([tokens(
        "not-a-real-access-token-2",
        "not-a-real-refresh-token-2",
    )]);
    let old = Grant {
        access: SecretToken::new("not-a-real-access-token".to_owned(), 28800),
        refresh: Zeroizing::new("not-a-real-refresh-token".to_owned()),
    };

    let new = refresh(&github, CLIENT_ID, &old).await.unwrap();

    assert_eq!(new.access.expose(), "not-a-real-access-token-2");
    assert_eq!(new.refresh.as_str(), "not-a-real-refresh-token-2");
    let posts = github.posts();
    assert_eq!(
        posts,
        [(
            TOKEN_URL.to_owned(),
            fields(&[
                ("client_id", CLIENT_ID),
                ("grant_type", "refresh_token"),
                ("refresh_token", "not-a-real-refresh-token"),
            ])
        )]
    );
    assert!(posts[0].1.iter().all(|(name, _)| name != "client_secret"));
}

#[test]
fn accepts_only_github_app_client_ids() {
    for id in ["Iv1.0123456789abcdef", "Iv23liAbCdEfGhIj", "Iv12345678"] {
        assert!(is_app_client_id(id), "{id}");
    }
    for id in [
        "",
        "Iv1234567",
        "Ov23liAbCdEfGhIj",
        "iv23liAbCdEfGhIj",
        "Iv23li-AbCdEfGhIj",
        " Iv23liAbCdEfGhIj",
    ] {
        assert!(!is_app_client_id(id), "{id}");
    }
}
