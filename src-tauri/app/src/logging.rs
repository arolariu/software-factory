//! The app's log, and the folder where its server keeps one too.

use std::{
    error::Error,
    io,
    panic::{AssertUnwindSafe, catch_unwind},
    path::{Path, PathBuf},
};

use log::{LevelFilter, Log, Metadata, Record};
use tauri::{AppHandle, Manager as _, Runtime, plugin::TauriPlugin};
use tauri_plugin_log::{RotationStrategy, Target, TargetKind};

use crate::{adapter, external};

/// Where the app and its server say what went wrong, in `desktop.log` and `otel.ndjson`.
fn log_folder(data: &Path) -> PathBuf {
    data.join("telemetry")
}

/// Opens that folder. If it can't, it stays quiet, because the owner is already reading an error. Never
/// call this on the main thread.
pub fn show_logs<R: Runtime>(app: &AppHandle<R>) {
    if let Ok(data) = app.path().app_local_data_dir()
        && let Some(folder) = folder_to_show(&data)
    {
        external::open_folder(&folder);
    }
}

/// The log's folder, or the nearest one there is.
pub fn folder_to_show(data: &Path) -> Option<PathBuf> {
    let folder = log_folder(data);
    let _ = adapter::create_data_directory(&folder);
    nearest_folder(&folder).map(Path::to_owned)
}

/// The folder itself, or the closest one above it that exists.
fn nearest_folder(folder: &Path) -> Option<&Path> {
    folder.ancestors().find(|folder| folder.is_dir())
}

/// Starts the app's log, unless it's open. If it can't be written, the terminal gets the reason and
/// the app runs without one.
pub fn open_log<R: Runtime>(app: &AppHandle<R>) {
    let is_open = log::max_level() > LevelFilter::Off;
    if !is_open && let Ok(data) = app.path().app_local_data_dir() {
        open_log_in(app, &data, &mut io::stderr());
    }
}

fn open_log_in<R: Runtime>(app: &AppHandle<R>, data: &Path, terminal: &mut impl io::Write) {
    let opened = logger(app, &log_folder(data), cfg!(debug_assertions)).and_then(
        |(plugin, level, logger)| {
            app.plugin(plugin)?;
            tauri_plugin_log::attach_logger(level, Box::new(Forgiving(logger)))?;
            Ok(())
        },
    );
    if let Err(error) = opened {
        let _ = writeln!(terminal, "Software Factory can't write its log: {error}");
    }
}

/// How much of our own code and of the libraries the log takes. A development build takes all it can.
fn levels(is_development: bool) -> (LevelFilter, LevelFilter) {
    if is_development {
        (LevelFilter::Trace, LevelFilter::Debug)
    } else {
        (LevelFilter::Info, LevelFilter::Warn)
    }
}

type Logger<R> = (TauriPlugin<R>, LevelFilter, Box<dyn Log>);

/// The log holds issues, exit codes, times and counts. Never add a title, a token, or a path or
/// address from the owner's work.
fn logger<R: Runtime>(
    app: &AppHandle<R>,
    folder: &Path,
    is_development: bool,
) -> Result<Logger<R>, Box<dyn Error>> {
    // The plugin would create a folder that others can read.
    adapter::create_data_directory(folder)?;
    let target = Target::new(TargetKind::Folder {
        path: folder.into(),
        file_name: Some("desktop".into()),
    });
    let (ours, theirs) = levels(is_development);
    let mut builder = tauri_plugin_log::Builder::new()
        .targets([target])
        .max_file_size(2_000_000)
        .rotation_strategy(RotationStrategy::KeepSome(3))
        .level(theirs);
    for name in [
        env!("CARGO_CRATE_NAME"),
        "factory_desktop_protocol",
        "factory_desktop_supervisor",
        "factory_desktop_vault_key",
    ] {
        builder = builder.level_for(name, ours);
    }
    Ok(builder.split(app)?)
}

/// How every address of the portal begins.
const PORTAL: &str = "http://127.0.0.1:";

/// Loses a line that can't be written. The plugin's own logger then turns to the terminal, and panics
/// if that's gone too.
struct Forgiving(Box<dyn Log>);

impl Log for Forgiving {
    fn enabled(&self, metadata: &Metadata) -> bool {
        self.0.enabled(metadata)
    }

    fn log(&self, record: &Record) {
        // The runtime names the page that it couldn't load, and that can be a run or a job.
        if record.args().to_string().contains(PORTAL) {
            return;
        }
        let _ = catch_unwind(AssertUnwindSafe(|| self.0.log(record)));
    }

    fn flush(&self) {
        self.0.flush();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::{Arc, Mutex};

    use log::Level;

    use super::*;
    use crate::proxy::tests::temp_dir;

    #[test]
    fn a_folder_that_cannot_be_made_leads_to_the_one_above() {
        let data = temp_dir("nearest");
        let folder = log_folder(&data);
        assert_eq!(nearest_folder(&folder), Some(&*data));
        // Something else has its name.
        std::fs::write(&folder, "").unwrap();
        assert_eq!(nearest_folder(&folder), Some(&*data));
        std::fs::remove_file(&folder).unwrap();
        std::fs::create_dir(&folder).unwrap();
        assert_eq!(nearest_folder(&folder), Some(&*folder));
        std::fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn the_log_has_our_details_and_only_the_warnings_of_others() {
        assert_eq!(logged(false), ["ours", "ours too", "their warning"]);
    }

    #[test]
    fn the_log_of_a_development_build_has_the_details_of_all() {
        assert_eq!(
            logged(true),
            [
                "ours",
                "ours too",
                "much of ours",
                "all of ours",
                "theirs",
                "much of theirs",
                "their warning"
            ]
        );
    }

    /// What the log takes of one line for each level that matters.
    fn logged(is_development: bool) -> Vec<String> {
        let app = tauri::test::mock_app();
        let folder = log_folder(&temp_dir(if is_development { "dev-log" } else { "log" }));
        let (_, _, logger) = logger(app.handle(), &folder, is_development).unwrap();
        for (target, level, message) in [
            ("software_factory::server", Level::Info, "ours"),
            ("factory_desktop_supervisor", Level::Info, "ours too"),
            ("software_factory", Level::Debug, "much of ours"),
            ("software_factory", Level::Trace, "all of ours"),
            ("tao::window", Level::Info, "theirs"),
            ("tao::window", Level::Debug, "much of theirs"),
            ("tao::window", Level::Trace, "too much"),
            ("tauri", Level::Warn, "their warning"),
        ] {
            logger.log(
                &Record::builder()
                    .target(target)
                    .level(level)
                    .args(format_args!("{message}"))
                    .build(),
            );
        }
        drop(logger);

        let text = std::fs::read_to_string(folder.join("desktop.log")).unwrap();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt as _;
            let mode = std::fs::metadata(&folder).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o700);
        }
        std::fs::remove_dir_all(folder.parent().unwrap()).unwrap();
        text.lines()
            .map(|line| line.rsplit_once("] ").unwrap().1.to_owned())
            .collect()
    }

    #[test]
    fn a_line_with_an_address_of_the_portal_is_left_out() {
        struct Kept(Arc<Mutex<Vec<String>>>);
        impl Log for Kept {
            fn enabled(&self, _: &Metadata) -> bool {
                true
            }
            fn log(&self, record: &Record) {
                self.0.lock().unwrap().push(record.args().to_string());
            }
            fn flush(&self) {}
        }
        let lines = Arc::default();
        let log = Forgiving(Box::new(Kept(Arc::clone(&lines))));
        for line in [
            "failed to navigate to url http://127.0.0.1:27419/runs/3f: invented",
            "The server starts again in 1s.",
        ] {
            log.log(&Record::builder().args(format_args!("{line}")).build());
        }
        assert_eq!(*lines.lock().unwrap(), ["The server starts again in 1s."]);
    }

    #[test]
    fn old_logs_go_and_the_servers_record_stays() {
        let app = tauri::test::mock_app();
        let folder = log_folder(&temp_dir("old-logs"));
        std::fs::create_dir_all(&folder).unwrap();
        let old = |day: u8| format!("desktop_2026-01-0{day}_08-00-00.log");
        for name in [old(1), old(2), old(3), old(4), "otel.ndjson".into()] {
            std::fs::write(folder.join(name), "").unwrap();
        }
        drop(logger(app.handle(), &folder, false).unwrap());

        let mut left: Vec<_> = std::fs::read_dir(&folder)
            .unwrap()
            .map(|file| file.unwrap().file_name().into_string().unwrap())
            .collect();
        left.sort();
        assert_eq!(
            left,
            ["desktop.log", &old(2), &old(3), &old(4), "otel.ndjson"]
        );
        std::fs::remove_dir_all(folder.parent().unwrap()).unwrap();
    }

    #[test]
    fn a_log_that_cannot_be_written_only_means_no_log() {
        let app = tauri::test::mock_app();
        for (in_the_way, is_folder) in [("telemetry", false), ("telemetry/desktop.log", true)] {
            let data = temp_dir("no-log");
            let path = data.join(in_the_way);
            if is_folder {
                std::fs::create_dir_all(path).unwrap();
            } else {
                std::fs::write(path, "").unwrap();
            }
            let mut terminal = Vec::new();
            open_log_in(app.handle(), &data, &mut terminal);
            let said = String::from_utf8(terminal).unwrap();
            assert!(
                said.starts_with("Software Factory can't write its log: "),
                "{said}"
            );
            std::fs::remove_dir_all(data).unwrap();
        }
    }

    #[test]
    fn a_log_that_breaks_later_does_not_stop_the_app() {
        struct Broken;
        impl Log for Broken {
            fn enabled(&self, _: &Metadata) -> bool {
                true
            }

            fn log(&self, _: &Record) {
                panic!("the disk is full and the terminal is gone");
            }

            fn flush(&self) {}
        }

        Forgiving(Box::new(Broken)).log(&Record::builder().build());
    }
}
