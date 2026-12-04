#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]
#[cfg(all(windows, not(target_arch = "x86_64")))]
compile_error!("The Software Factory desktop application supports Windows x64 only.");

pub mod adapter;

#[cfg(windows)]
fn main() {
    tauri::Builder::default()
        .manage(adapter::DesktopAdapter::default())
        .build(tauri::generate_context!())
        .expect("Failed to initialize Software Factory.")
        .run(|_, event| {
            if matches!(event, tauri::RunEvent::ExitRequested { .. }) {
                return;
            }
        });
}

#[cfg(not(windows))]
fn main() {
    panic!("Software Factory's desktop application is supported only on Windows x64.");
}

#[cfg(test)]
mod tests;
