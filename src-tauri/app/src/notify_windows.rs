//! Notifications on Windows. Tauri's plugin stops listening once a notification has left the screen.
//! These stay alive, so that a click in the notification center can still arrive while the app runs.

use std::{
    collections::VecDeque,
    sync::{Mutex, PoisonError},
    thread,
};

use tauri::{AppHandle, Runtime};
use windows::{
    Data::Xml::Dom::XmlDocument,
    Foundation::TypedEventHandler,
    UI::Notifications::{ToastNotification, ToastNotificationManager},
    core::{HSTRING, Result, h},
};

use crate::{notify::Notice, window};

const KEPT: usize = 50;

/// The last notifications. Windows forgets their handlers when they're dropped.
static SHOWN: Mutex<VecDeque<ToastNotification>> = Mutex::new(VecDeque::new());

/// Shows a notification in the background. The server's thread calls this and must not wait.
pub fn show_notice<R: Runtime>(app: &AppHandle<R>, notice: &Notice) {
    let (app, notice) = (app.clone(), notice.clone());
    thread::spawn(move || match show(&app, &notice) {
        Ok(()) => log::info!("A notification went out."),
        Err(error) => log::warn!("A notification couldn't be shown: {error}."),
    });
}

fn show<R: Runtime>(app: &AppHandle<R>, notice: &Notice) -> Result<()> {
    let toast = ToastNotification::CreateToastNotification(&document(notice)?)?;
    let (handle, href) = (app.clone(), notice.href.clone());
    toast.Activated(&TypedEventHandler::new(move |_, _| {
        window::show(&handle, Some(href.clone()));
        Ok(())
    }))?;
    ToastNotificationManager::CreateToastNotifierWithId(&app_id(app))?.Show(&toast)?;
    let mut shown = SHOWN.lock().unwrap_or_else(PoisonError::into_inner);
    shown.push_back(toast);
    if shown.len() > KEPT {
        shown.pop_front();
    }
    Ok(())
}

/// Windows shows nothing for an app without a Start menu entry of this name. The installer makes one.
/// A development build has none, so it borrows PowerShell's.
fn app_id<R: Runtime>(app: &AppHandle<R>) -> HSTRING {
    if cfg!(debug_assertions) {
        h!(r"{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\WindowsPowerShell\v1.0\powershell.exe").clone()
    } else {
        HSTRING::from(&app.config().identifier)
    }
}

/// What the notification says. The texts are added afterwards, so they can't become markup.
fn document(notice: &Notice) -> Result<XmlDocument> {
    let document = XmlDocument::new()?;
    document.LoadXml(h!(
        r#"<toast><visual><binding template="ToastGeneric"><text/><text/></binding></visual></toast>"#
    ))?;
    let lines = document.GetElementsByTagName(h!("text"))?;
    for (index, line) in [&notice.title, &notice.body].into_iter().enumerate() {
        lines
            .Item(index as u32)?
            .SetInnerText(&HSTRING::from(line))?;
    }
    Ok(document)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn titles_stay_text() {
        let notice = Notice {
            title: "Plan <approval>".into(),
            body: r#"Q&A "for" </text><image src="x"/>"#.into(),
            href: "/runs/3f".to_owned().try_into().unwrap(),
        };
        let document = document(&notice).unwrap();
        let count = |name| document.GetElementsByTagName(name).unwrap().Length();
        assert_eq!(count(h!("text")).unwrap(), 2);
        assert_eq!(count(h!("image")).unwrap(), 0);
        let xml = document.GetXml().unwrap().to_string();
        assert!(xml.contains("<text>Plan &lt;approval&gt;</text>"), "{xml}");
    }
}
