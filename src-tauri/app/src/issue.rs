//! What can keep the app or its server from running, and what to tell the owner about it.

use std::{error::Error, fmt, io};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StartupIssue {
    AlreadyRunning,
    DataDirectory,
    Owner,
    Vault,
    UpgradeBlocked,
    CredentialCleanup,
    Runtime,
    RuntimeExited,
    /// The window couldn't be sent to the portal.
    Window,
    Unknown,
}

impl StartupIssue {
    pub fn from_error(error: &(dyn Error + 'static)) -> Self {
        let mut error = Some(error);
        while let Some(current) = error {
            let text = current.to_string();
            let kind = current.downcast_ref::<io::Error>().map(io::Error::kind);
            if text.contains("Another Factory process owns this data directory") {
                return Self::AlreadyRunning;
            }
            if text.contains("Desktop instance lock") {
                return if kind == Some(io::ErrorKind::WouldBlock) {
                    Self::AlreadyRunning
                } else {
                    Self::DataDirectory
                };
            }
            if text.contains("Desktop data directory")
                || text.contains("data directory is not writable")
            {
                return Self::DataDirectory;
            }
            if text.contains("GitHub App does not match the Factory owner") {
                return Self::Owner;
            }
            if text.contains("Database upgrade blocked") {
                return Self::UpgradeBlocked;
            }
            if text.contains("Credential cleanup failed") {
                return Self::CredentialCleanup;
            }
            if text.contains("Desktop vault key")
                || text.contains("credential vault")
                || text.contains("native credential vault")
            {
                return Self::Vault;
            }
            if text.contains("Desktop runtime paths")
                || text.contains("Desktop sidecar launch")
                || text.contains("Packaged portal files")
                || text.contains("Invalid desktop readiness")
            {
                return Self::Runtime;
            }
            if kind == Some(io::ErrorKind::PermissionDenied) {
                return Self::DataDirectory;
            }
            error = current.source();
        }
        Self::Unknown
    }

    pub fn message(self) -> &'static str {
        match self {
            Self::AlreadyRunning => {
                "Another Software Factory instance is already using its data directory. Close that instance and try again."
            }
            Self::DataDirectory => {
                "Software Factory cannot access its data directory. Check that the folder is writable and that the operating system allows the app to use it."
            }
            Self::Owner => {
                "This desktop data directory belongs to a different GitHub App. Restore the original app configuration or rebind the owner, then try again."
            }
            Self::Vault => {
                "Software Factory could not open its credential vault. Unlock the secure store for the same desktop account. If the vault or key is missing or invalid, restore both databases from the same backup and use the matching vault key before restarting."
            }
            Self::UpgradeBlocked => {
                "Database upgrade blocked. Keep using the previous version for unsupported run or job history. If only pending writes block the upgrade, reconcile them there and retry. If the previous version no longer starts, first restore both databases from the newest backups/pre-migration-vN-... folder, where N is that version's schema number."
            }
            Self::CredentialCleanup => {
                "Credential cleanup failed. Check that both databases are writable. If the vault is missing or invalid, restore both databases from the same backup and use the matching vault key before restarting."
            }
            Self::Runtime => {
                "The Software Factory installation is incomplete. Repair or reinstall the application, then try again."
            }
            Self::RuntimeExited => {
                "The background service keeps stopping. Try again, or look in the logs to see why. Your page is still open, so nothing you typed is lost."
            }
            Self::Window => {
                "Software Factory could not open your workspace. Try again. If that doesn't help, quit and start the app again, or look in the logs to see why."
            }
            Self::Unknown => {
                "Software Factory could not start. Verify the installation and data directory, then try again."
            }
        }
    }
}

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StartupFailure {
    Builder,
    Run(i32),
}

impl fmt::Display for StartupFailure {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Builder => formatter.write_str("the desktop application could not be built"),
            Self::Run(code) => {
                write!(formatter, "the desktop application exited with code {code}")
            }
        }
    }
}
