#![cfg_attr(all(not(debug_assertions), windows), windows_subsystem = "windows")]
#[cfg(not(any(
    all(target_os = "linux", target_arch = "x86_64"),
    all(target_os = "windows", target_arch = "x86_64"),
    all(target_os = "macos", target_arch = "aarch64")
)))]
compile_error!(
    "The Software Factory desktop application supports Linux x64, Windows x64 and macOS Apple Silicon."
);

pub mod adapter;
mod external;
mod proxy;

fn main() {
    if run().is_err() {
        eprintln!("Software Factory could not start.");
        std::process::exit(1);
    }
}

fn run() -> Result<(), Box<dyn std::error::Error>> {
    use tauri::{Manager as _, RunEvent};

    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .manage(adapter::DesktopAdapter::default());
    #[cfg(feature = "desktop-e2e")]
    let builder = builder
        .plugin(tauri_plugin_wdio::init())
        .plugin(tauri_plugin_wdio_webdriver::init());

    builder
        .setup(|app| {
            if start_shell(app).is_err() {
                show_startup_error(app);
            }
            Ok(())
        })
        .build(tauri::generate_context!())?
        .run(|app, event| {
            let stop = match event {
                RunEvent::Exit | RunEvent::ExitRequested { .. } => true,
                RunEvent::WindowEvent {
                    label,
                    event: tauri::WindowEvent::CloseRequested { .. },
                    ..
                } => label == "main",
                _ => false,
            };
            if stop {
                app.state::<adapter::DesktopAdapter>().stop();
            }
        });
    Ok(())
}

fn start_shell<R: tauri::Runtime>(
    app: &mut tauri::App<R>,
) -> Result<(), Box<dyn std::error::Error>> {
    use std::path::PathBuf;

    use tauri::{
        Manager, WebviewUrl,
        webview::{NewWindowResponse, WebviewWindowBuilder},
    };

    let stage_dir = std::env::var_os("FACTORY_DESKTOP_STAGE")
        .map(PathBuf::from)
        .unwrap_or(app.path().resource_dir()?.join("runtime"));
    let data_dir = app.path().app_data_dir()?;
    let github_client_id = std::env::var("FACTORY_GITHUB_CLIENT_ID").ok();
    let binding = app.state::<adapter::DesktopAdapter>().start(
        &stage_dir,
        &data_dir,
        github_client_id.as_deref(),
    )?;
    let origin = binding.origin.clone();
    let navigation_origin = origin.clone();
    let new_window_origin = origin.clone();
    #[cfg(feature = "desktop-e2e")]
    let readiness_origin = origin.clone();
    let window_builder =
        WebviewWindowBuilder::new(app, "main", WebviewUrl::External("about:blank".parse()?))
            .title("Software Factory")
            .visible(false)
            .on_navigation(move |url| {
                if url.as_str() == "about:blank" || navigation_origin.allows_navigation(url) {
                    return true;
                }
                open_external(url);
                false
            })
            .on_new_window(move |url, _| {
                if !new_window_origin.allows_navigation(&url) {
                    open_external(&url);
                }
                NewWindowResponse::Deny
            });
    #[cfg(feature = "desktop-e2e")]
    let window_builder = window_builder.on_page_load(move |_, payload| {
        use tauri::webview::PageLoadEvent;

        if payload.event() == PageLoadEvent::Finished
            && readiness_origin.allows_navigation(payload.url())
            && let Some(marker) = std::env::var_os("FACTORY_DESKTOP_SMOKE_READY_FILE")
        {
            use std::io::Write as _;

            if let Ok(mut file) = std::fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(marker)
            {
                let _ = writeln!(file, "{}", readiness_origin.as_url());
                let _ = file.sync_all();
            }
        }
    });
    let window = window_builder.build()?;
    window.set_cookie(binding.proof)?;
    window.navigate(origin.as_url().clone())?;
    window.show()?;
    Ok(())
}

fn show_startup_error<R: tauri::Runtime>(app: &tauri::App<R>) {
    use tauri_plugin_dialog::{DialogExt, MessageDialogButtons, MessageDialogKind};

    let app_handle = app.handle().clone();
    let dialog = app
        .dialog()
        .message(
            "Software Factory could not start. Check that no other instance is running, the installation is intact and the data directory is writable, then try again.",
        )
        .title("Software Factory")
        .kind(MessageDialogKind::Error)
        .buttons(MessageDialogButtons::Ok);
    let _dialog = std::thread::spawn(move || {
        let _ = dialog.blocking_show();
        app_handle.exit(1);
    });
}

fn open_external(url: &url::Url) {
    if external::should_open_externally(url) {
        let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    }
}

#[cfg(test)]
mod tests;
