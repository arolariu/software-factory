import type { DESKTOP_UPDATE_REASONS } from '../../../shared/core/desktop-constants.js';
import type { UpdateDto } from '../../../shared/slices/updates/schemas.js';
import { logUiEvent } from '../../shell/telemetry/logger.js';
import { UPDATE_DISMISSED_KEY } from './constants.js';

/** Whether the banner shows: a release that is newer than the running version, and not the one that was put off. */
export function shouldShow(update: UpdateDto, dismissed: string | null): boolean {
  return update.available && update.latest !== null && update.latest !== dismissed;
}

/** The version that the owner put off, or null. Storage that can't be read counts as nothing put off. */
export function readDismissed(): string | null {
  try {
    return localStorage.getItem(UPDATE_DISMISSED_KEY);
  } catch {
    logUiEvent('warn', 'UI_PREFERENCES_READ_FAILED');
    return null;
  }
}

/** Puts this version off, for this browser or app. A newer one still shows. */
export function dismiss(version: string): void {
  try {
    localStorage.setItem(UPDATE_DISMISSED_KEY, version);
  } catch {
    logUiEvent('warn', 'UI_PREFERENCES_WRITE_FAILED');
  }
}

/** Shows a version again that was put off. */
export function forgetDismissed(): void {
  try {
    localStorage.removeItem(UPDATE_DISMISSED_KEY);
  } catch {
    logUiEvent('warn', 'UI_PREFERENCES_WRITE_FAILED');
  }
}

/** What the owner is told after asking for a check. */
export function checkNotice(update: UpdateDto): { tone: 'success' | 'info' | 'error'; message: string } {
  if (update.latest === null) return { tone: 'error', message: 'Could not check for updates. Try again later.' };
  return update.available
    ? { tone: 'info', message: `Version ${update.latest} is available.` }
    : { tone: 'success', message: `Up to date (${update.current}).` };
}

const reasons: Record<(typeof DESKTOP_UPDATE_REASONS)[number], string> = {
  unsupported: "This copy of the app can't update itself. It may be a development build, or the folder it is installed in can't be written to.",
  space: "There isn't enough free space next to the app to install the update.",
  download: "The update didn't download. Check your connection and try again.",
  signature: "The update didn't pass its signature check, so it wasn't installed.",
  install: "The update couldn't be installed. Download the new version by hand instead.",
  offered: 'That version is no longer offered. Check for updates again.',
};

/** What the owner is told when the app says why an update can't go on. The words are the page's own. */
export const reasonText = (reason: keyof typeof reasons): string => reasons[reason];
