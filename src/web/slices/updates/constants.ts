/** Local-storage key that holds the version the owner put off with Later. */
export const UPDATE_DISMISSED_KEY = 'factory.updateDismissed';

/** Telemetry `ui.component` attribute value for the update banner. */
export const UPDATE_TELEMETRY_COMPONENT = 'UpdateBanner' as const;

/** How often the page asks the app where the download is. */
export const UPDATE_POLL_MS = 1_000;

/** How long the page waits to ask the app again when it didn't answer, while the banner offers its update. */
export const UPDATE_APP_RETRY_MS = 5_000;

/** How often a page that stays open asks the server again. The server itself checks about every day. */
export const UPDATE_REFRESH_MS = 3_600_000;

/** How long a page that found no check yet waits to ask once more: the server's first check starts 30 seconds after it does, and can take 10. */
export const UPDATE_FIRST_CHECK_RETRY_MS = 45_000;

/** How long one request about the update can take. */
export const UPDATE_REQUEST_MS = 30_000;
