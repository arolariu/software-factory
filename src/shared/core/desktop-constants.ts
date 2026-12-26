/** Systems that the desktop app runs on. */
export const DESKTOP_PLATFORMS = ['windows', 'macos', 'linux'] as const;

/** What the app's menu asks of the page. */
export const DESKTOP_PAGE_COMMANDS = ['back', 'forward', 'reload', 'find'] as const;

/** Folders of the app that the system's file manager can show. */
export const DESKTOP_FOLDERS = ['data', 'logs'] as const;

/** The app's own settings. Each is on or off. */
export const DESKTOP_SETTINGS = ['notifyWaiting', 'notifyFailed', 'notifyFinished', 'startAtLogin', 'keepAwake'] as const;

/** Where the app is with installing an update. */
export const DESKTOP_UPDATE_STATES = ['idle', 'downloading', 'asking', 'installing', 'failed'] as const;

/** Why the app can't install an update, or why an installation failed. `idle` carries only `unsupported`. */
export const DESKTOP_UPDATE_REASONS = ['unsupported', 'space', 'download', 'signature', 'install', 'offered'] as const;
