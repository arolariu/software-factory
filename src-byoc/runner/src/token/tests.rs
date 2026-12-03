use super::{SecretToken, connection_token};

#[test]
fn connection_tokens_are_random_hex() {
    let first = connection_token();
    let second = connection_token();
    for token in [&first, &second] {
        assert_eq!(token.len(), 64);
        assert!(
            token
                .bytes()
                .all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f')),
            "a connection token isn't lower-case hex"
        );
        // The runtime's entrypoint rejects values shaped like GitHub tokens.
        assert!(!token.starts_with("gh") && !token.starts_with("github_pat_"));
    }
    // Compared without `assert_ne!`, which would print them.
    assert!(first != second, "two connection tokens were the same");
}

#[test]
fn secret_token_debug_hides_the_value() {
    let token = SecretToken::new("not-a-real-copilot-token".to_owned(), 3600);
    assert_eq!(format!("{token:?}"), "SecretToken(***)");
    assert_eq!(token.expose(), "not-a-real-copilot-token");
}
