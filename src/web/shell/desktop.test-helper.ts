import { desktopMessage } from '../../shared/core/desktop.js';
import type { Desktop } from './desktop.js';

/**
 * Stands in for the app: sets up what its start-up script leaves in the page, with these events already waiting.
 * The script is `receiver_script` in `src-tauri/app/src/page.rs`.
 */
export function fakeDesktop(platform: NonNullable<Desktop['platform']>, ...waiting: unknown[]) {
  const app = {
    events: [desktopMessage('page', 'host', { platform }), ...waiting],
    receive(message: unknown) {
      this.events.push(message);
      window.dispatchEvent(new Event('factory-desktop'));
    },
    drafts: null as (() => string) | null,
  };
  window.__factoryDesktop = app;
  return app;
}
