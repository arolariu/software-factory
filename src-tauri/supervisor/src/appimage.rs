//! What an AppImage does to the variables of its app.

use std::{
    env,
    ffi::OsString,
    path::{Path, PathBuf},
};

/// The owner's own variables, out of the app's. An AppImage puts its folders into those, and a program of
/// the system that finds its libraries there often can't start.
pub fn owners_variables(
    of_the_app: impl IntoIterator<Item = (OsString, OsString)>,
) -> Vec<(OsString, OsString)> {
    // They only say where the AppImage is, how it was started and how it looks.
    const ITS_OWN: [&str; 5] = ["APPDIR", "APPIMAGE", "ARGV0", "OWD", "GTK_THEME"];

    let mut variables: Vec<_> = of_the_app.into_iter().collect();
    let folder = variables.iter().find(|(name, _)| name == "APPDIR");
    if let Some((_, folder)) = folder.cloned() {
        variables.retain_mut(|(name, value)| {
            !ITS_OWN.iter().any(|own| name == *own) && leaves_something(value, Path::new(&folder))
        });
    }
    variables
}

/// Takes the app's folders out of a list, and says whether anything is left.
fn leaves_something(list: &mut OsString, app: &Path) -> bool {
    let folders: Vec<PathBuf> = env::split_paths(list).collect();
    if !folders.iter().any(|folder| folder.starts_with(app)) {
        return true;
    }
    let others = folders
        .iter()
        .filter(|folder| !folder.starts_with(app) && !folder.as_os_str().is_empty());
    *list = env::join_paths(others).unwrap_or_default();
    !list.is_empty()
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn the_owners_variables_have_nothing_of_the_app() {
        const APP: &str = "/tmp/.mount_SoftwaX";
        let owners = |name: &str, value: &str| {
            let variable = (name.into(), value.replace("APP", APP).into());
            let found = owners_variables([("APPDIR".into(), APP.into()), variable]);
            assert!(found.len() < 2, "{found:?}");
            found.into_iter().next().map(|(found, value)| {
                assert_eq!(found, name);
                value.into_string().unwrap()
            })
        };
        for (name, value, expected) in [
            (
                "PATH",
                "APP/usr/bin/:/home/o/.cargo/bin:/usr/bin",
                Some("/home/o/.cargo/bin:/usr/bin"),
            ),
            (
                "XDG_DATA_DIRS",
                "APP/usr/share/:APP/usr/share:/usr/share:",
                Some("/usr/share"),
            ),
            ("LD_LIBRARY_PATH", "APP/usr/lib/:APP/lib64/:", None),
            ("GTK_PATH", "APP//usr/lib/gtk-3.0", None),
            ("PYTHONHOME", "APP/usr/", None),
            // These name no folder of the app, but they're about nothing else.
            ("GTK_THEME", "Adwaita:light", None),
            ("ARGV0", "/home/o/Software Factory", None),
        ] {
            assert_eq!(owners(name, value).as_deref(), expected, "{name}");
        }
        // The rest stays as it is.
        for (name, value) in [
            ("HOME", "/home/o"),
            ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/run/user/1000/bus"),
            ("OLD_MOUNT", "/tmp/.mount_SoftwaXY/usr"),
            ("EMPTY", ""),
        ] {
            assert_eq!(owners(name, value).as_deref(), Some(value), "{name}");
        }
        // Without an AppImage, they're all the owner's.
        let theme = ("GTK_THEME".into(), "Adwaita".into());
        assert_eq!(owners_variables([theme]).len(), 1);
    }
}
