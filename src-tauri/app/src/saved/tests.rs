use std::{fs, path::Path};

use tauri::{Manager as _, webview::DownloadEvent};

use super::*;
use crate::{page::PageEvents, proxy::tests::temp_dir, tests::mock_app};

fn address(number: usize) -> Url {
    format!("blob:http://127.0.0.1:27419/{number}")
        .parse()
        .unwrap()
}

#[test]
fn a_name_from_the_page_is_only_ever_a_name() {
    for (suggested, name) in [
        ("insights.csv", "insights.csv"),
        ("Q4 résumé 報告.pdf", "Q4 résumé 報告.pdf"),
        (r"..\..\evil.lnk", "evil.lnk"),
        ("../../etc/passwd", "passwd"),
        ("/etc/", "download"),
        (".bashrc", "bashrc"),
        ("a<b>:c?.csv", "a_b__c_.csv"),
        ("a\tb\n.csv", "a_b_.csv"),
        // It would read "invoice_exe.pdf".
        ("invoice_\u{202e}fdp.exe", "invoice__fdp.exe"),
        ("report. ", "report"),
        ("   ", "download"),
        ("..", "download"),
        ("", "download"),
        // Windows takes these for devices, whatever comes after the dot.
        ("CON.txt", "_CON.txt"),
        ("nul", "_nul"),
        ("com1.tar.gz", "_com1.tar.gz"),
        ("LPT9 .txt", "_LPT9 .txt"),
        ("console.txt", "console.txt"),
        ("com10.txt", "com10.txt"),
    ] {
        assert_eq!(safe_name(suggested), name, "{suggested:?}");
    }
}

#[test]
fn a_long_name_keeps_its_end_and_fits_everywhere() {
    let long = safe_name(&format!("{}.csv", "x".repeat(300)));
    assert_eq!((long.chars().count(), long.ends_with(".csv")), (120, true));
    // Linux counts bytes, and allows 255 of them.
    let wide = safe_name(&format!("{}.csv", "報".repeat(300)));
    assert!(wide.len() <= 200 && wide.ends_with("報.csv"), "{wide}");
    // That's no file type.
    let odd = safe_name(&format!("a.{}", "b".repeat(300)));
    assert_eq!((odd.chars().count(), odd.starts_with("a.b")), (120, true));
}

#[test]
fn never_overwrites() {
    let folder = temp_dir("never-overwrites");
    let files = SavedFiles::default();
    for taken in ["insights.csv", "insights (1).csv", "notes"] {
        fs::write(folder.join(taken), "").unwrap();
    }
    let save = |number, name: &str| files.requested(&address(number), &folder.join(name), &folder);
    assert_eq!(save(1, "insights.csv"), folder.join("insights (2).csv"));
    // The one before isn't on the disk yet.
    assert_eq!(save(2, "insights.csv"), folder.join("insights (3).csv"));
    assert_eq!(save(3, "notes"), folder.join("notes (1)"));
    fs::remove_dir_all(folder).unwrap();
}

/// Writing to a broken link would create the file where it points.
#[cfg(unix)]
#[test]
fn a_broken_link_is_in_the_way_too() {
    let folder = temp_dir("broken-link");
    std::os::unix::fs::symlink(folder.join("elsewhere"), folder.join("a.csv")).unwrap();
    let path = SavedFiles::default().requested(&address(1), &folder.join("a.csv"), &folder);
    assert_eq!(path, folder.join("a (1).csv"));
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn remembers_where_it_saved_even_when_the_system_does_not_say() {
    let folder = temp_dir("remembers-saved");
    let files = SavedFiles::default();
    let path = files.requested(&address(1), Path::new("insights.csv"), &folder);
    let Some(PageEvent::Saved {
        id,
        name,
        folder: place,
    }) = files.finished(&address(1), true)
    else {
        panic!("not saved");
    };
    assert_eq!(name, "insights.csv");
    assert_eq!(place, folder.file_name().unwrap().to_str().unwrap());
    assert_eq!(files.path(&id), Some(path));
    assert_eq!(files.path("guess"), None);
    // Each file is over once.
    assert_eq!(files.finished(&address(1), true), None);
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn says_which_file_is_not_saved() {
    let folder = temp_dir("not-saved");
    let files = SavedFiles::default();
    files.requested(&address(1), Path::new("one.csv"), &folder);
    files.requested(&address(2), Path::new("two.csv"), &folder);
    let name = "two.csv".to_owned();
    assert_eq!(
        files.finished(&address(2), false),
        Some(PageEvent::SaveFailed { name })
    );
    // Its name is free again, and the other one still comes.
    let again = files.requested(&address(3), Path::new("two.csv"), &folder);
    assert_eq!(again, folder.join("two.csv"));
    assert!(matches!(
        files.finished(&address(1), true),
        Some(PageEvent::Saved { .. })
    ));
    fs::remove_dir_all(folder).unwrap();
}

#[test]
fn forgets_the_oldest_of_many() {
    let folder = temp_dir("many-saved");
    let files = SavedFiles::default();
    let ids: Vec<_> = (0..51)
        .map(|number| {
            files.requested(&address(number), Path::new("a.csv"), &folder);
            match files.finished(&address(number), true) {
                Some(PageEvent::Saved { id, .. }) => id,
                other => panic!("not saved: {other:?}"),
            }
        })
        .collect();
    assert_eq!(files.path(&ids[0]), None);
    assert!(files.path(&ids[1]).is_some() && files.path(&ids[50]).is_some());
    fs::remove_dir_all(folder).unwrap();
}

/// **Save as** asks for the place first, and before it replaces a file.
#[cfg(windows)]
#[test]
fn keeps_the_place_that_the_owner_chose() {
    let downloads = temp_dir("downloads");
    let desktop = temp_dir("desktop");
    let chosen = desktop.join("chart.png");
    fs::write(&chosen, "").unwrap();
    let files = SavedFiles::default();
    assert_eq!(files.requested(&address(1), &chosen, &downloads), chosen);
    // The same folder, written in another way.
    let same = downloads.join("..").join(downloads.file_name().unwrap());
    let path = files.requested(&address(2), &same.join("CON.png"), &downloads);
    assert_eq!(path, downloads.join("_CON.png"));
    for folder in [downloads, desktop] {
        fs::remove_dir_all(folder).unwrap();
    }
}

/// The others only pass on the name that the page chose.
#[cfg(not(windows))]
#[test]
fn a_page_cannot_choose_the_folder() {
    let downloads = temp_dir("downloads");
    let path =
        SavedFiles::default().requested(&address(1), Path::new("/etc/cron.d/job"), &downloads);
    assert_eq!(path, downloads.join("job"));
    fs::remove_dir_all(downloads).unwrap();
}

#[test]
fn tells_the_page_what_became_of_a_file() {
    let (app, data) = mock_app("tells-saved");
    let mut destination = Path::new("sf-test-export.csv").to_owned();
    let url = address(1);
    assert!(follow(
        app.handle(),
        DownloadEvent::Requested {
            url,
            destination: &mut destination
        }
    ));
    assert!(destination.is_absolute(), "{}", destination.display());
    let (url, path) = (address(1), None);
    assert!(follow(
        app.handle(),
        DownloadEvent::Finished {
            url,
            path,
            success: false
        }
    ));
    let scripts = app.state::<Arc<PageEvents>>().page_finished().concat();
    assert!(
        scripts.contains("saveFailed") && scripts.contains("sf-test-export"),
        "{scripts}"
    );
    fs::remove_dir_all(data).unwrap();
}
