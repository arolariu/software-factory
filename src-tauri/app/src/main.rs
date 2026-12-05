#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#[cfg(all(windows, not(target_arch = "x86_64")))]
compile_error!("The Software Factory desktop application supports Windows x64 only.");

pub mod adapter;
#[cfg_attr(not(windows), allow(dead_code))]
mod proxy;

#[cfg(windows)]
fn main() {
    if let Err(error) = run() {
        eprintln!("Software Factory could not start: {error}");
        show_startup_error();
        std::process::exit(1);
    }
}

#[cfg(windows)]
fn show_startup_error() {
    use std::os::windows::ffi::OsStrExt;

    use windows_sys::Win32::UI::WindowsAndMessaging::{MB_ICONERROR, MB_OK, MessageBoxW};

    let title = std::ffi::OsStr::new("Software Factory")
        .encode_wide()
        .chain([0])
        .collect::<Vec<_>>();
    let message = std::ffi::OsStr::new(
        "Software Factory could not start. Check the installation and data directory, then try again.",
    )
    .encode_wide()
    .chain([0])
    .collect::<Vec<_>>();
    unsafe {
        MessageBoxW(
            std::ptr::null_mut(),
            message.as_ptr(),
            title.as_ptr(),
            MB_OK | MB_ICONERROR,
        );
    }
}

#[cfg(windows)]
fn run() -> Result<(), Box<dyn std::error::Error>> {
    use std::path::PathBuf;

    use tauri::{
        Manager, RunEvent, WebviewUrl,
        webview::{NewWindowResponse, WebviewWindowBuilder},
    };

    tauri::Builder::default()
        .manage(adapter::DesktopAdapter::default())
        .setup(|app| {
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
            let readiness_origin = origin.clone();
            let window = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External("about:blank".parse()?),
            )
            .title("Software Factory")
            .visible(false)
            .on_navigation(move |url| {
                if url.as_str() == "about:blank" || navigation_origin.allows_navigation(url) {
                    return true;
                }
                open_provider(url);
                false
            })
            .on_new_window(move |url, _| {
                if !new_window_origin.allows_navigation(&url) {
                    open_provider(&url);
                }
                NewWindowResponse::Deny
            })
            .on_page_load(move |_, payload| {
                use tauri::webview::PageLoadEvent;

                if payload.event() == PageLoadEvent::Finished
                    && readiness_origin.allows_navigation(payload.url())
                {
                    if let Some(marker) = std::env::var_os("FACTORY_DESKTOP_SMOKE_READY_FILE") {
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
                }
            })
            .build()?;
            window.set_cookie(binding.proof)?;
            window.navigate(origin.as_url().clone())?;
            window.show()?;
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

#[cfg(windows)]
fn open_provider(url: &url::Url) {
    if adapter::should_open_externally(url) {
        let _ = tauri_plugin_opener::open_url(url.as_str(), None::<&str>);
    }
}

#[cfg(not(windows))]
fn main() {
    panic!("Software Factory's desktop application is supported only on Windows x64.");
}

#[cfg(test)]
mod tests;
