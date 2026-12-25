fn main() {
    let supported = matches!(
        (
            std::env::var("CARGO_CFG_TARGET_OS").as_deref(),
            std::env::var("CARGO_CFG_TARGET_ARCH").as_deref(),
        ),
        (Ok("linux"), Ok("x86_64")) | (Ok("windows"), Ok("x86_64")) | (Ok("macos"), Ok("aarch64"))
    );
    if supported {
        // Without this list, Tauri would let every page that comes with the app call every command.
        let commands = tauri_build::AppManifest::new().commands(&["retry", "show_logs", "quit"]);
        tauri_build::try_build(tauri_build::Attributes::new().app_manifest(commands))
            .expect("Tauri couldn't prepare the build");
    }
}
