//! What can keep the app or its server from running, and what to tell the owner about it.

use std::{error::Error, fmt, io};

#[derive(Clone, Copy, Debug, Eq, PartialEq)]
pub enum StartupIssue {
    AlreadyRunning,
    DataDirectory,
    Owner,
    /// The computer's key store doesn't give the vault key.
    KeyStore,
    Vault,
    TooNew,
    UpgradeTooOld,
    UpgradeBlocked,
    CredentialCleanup,
    Git,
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
            if text.contains("Database from a newer version") {
                return Self::TooNew;
            }
            if text.contains("Database too old to upgrade") {
                return Self::UpgradeTooOld;
            }
            if text.contains("Database upgrade blocked") {
                return Self::UpgradeBlocked;
            }
            if text.contains("Credential cleanup failed") {
                return Self::CredentialCleanup;
            }
            if text.contains("Git is not available") {
                return Self::Git;
            }
            if text.contains("Secret Service is unavailable")
                || text.contains("Keychain is unavailable")
            {
                return Self::KeyStore;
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
            // A package names no publisher, so macOS asks again after each update.
            #[cfg(target_os = "macos")]
            Self::KeyStore => {
                "Software Factory can't read its key from your keychain. If macOS asks for the keychain's password, enter it and choose Always Allow. Then try again."
            }
            #[cfg(not(target_os = "macos"))]
            Self::KeyStore => {
                "Software Factory can't use your desktop's keyring. Unlock it, or choose a password if your desktop wants to make one. If you have none, install GNOME Keyring or KWallet. Then try again."
            }
            Self::Vault => {
                "Software Factory could not open its credential vault. Unlock the secure store for the same desktop account. If the vault or key is missing or invalid, restore both databases from the same backup and use the matching vault key before restarting."
            }
            Self::TooNew => {
                "This version of Software Factory is older than your data. Start the newest version that you've used, or restore the backup from before its upgrade. Nothing was changed."
            }
            Self::UpgradeTooOld => {
                "Software Factory can't upgrade this database, because it is from a much older version. Start a build of commit a87f8565f once, then start this one. Nothing was changed."
            }
            Self::UpgradeBlocked => {
                "Some stored data doesn't fit this version, so nothing was changed. Keep using the previous version."
            }
            Self::CredentialCleanup => {
                "Credential cleanup failed. Check that both databases are writable. If the vault is missing or invalid, restore both databases from the same backup and use the matching vault key before restarting."
            }
            // On Windows, only a new process sees the folders that an installer adds to PATH.
            Self::Git => {
                "Software Factory needs Git and can't find it on this computer. Install Git 2.38 or later from git-scm.com. Then quit the app and start it again."
            }
            Self::Runtime => {
                "The Software Factory installation is incomplete. Repair or reinstall the application, then try again."
            }
            Self::RuntimeExited => {
                "The background service keeps stopping. Try again, or look in the logs to see why."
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
