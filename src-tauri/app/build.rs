fn main() {
    let supported = matches!(
        (
            std::env::var("CARGO_CFG_TARGET_OS").as_deref(),
            std::env::var("CARGO_CFG_TARGET_ARCH").as_deref(),
        ),
        (Ok("linux"), Ok("x86_64")) | (Ok("windows"), Ok("x86_64")) | (Ok("macos"), Ok("aarch64"))
    );
    if supported {
        tauri_build::build();
    }
}
