import { mount } from 'svelte';
import AppShell from './shell/AppShell.svelte';
import { initBrowserTelemetry, type BrowserTelemetryOptions } from './shell/telemetry/bootstrap/bootstrap.js';

/** Mounts the Software Factory SPA shell onto `target`, optionally initializing browser OpenTelemetry. */
export function mountPortal(
  target: HTMLElement | null,
  options?: { telemetry?: boolean | BrowserTelemetryOptions },
) {
  if (!target) return undefined;
  const telemetryOption = options?.telemetry ?? (import.meta.env.MODE !== 'test');
  if (telemetryOption) {
    initBrowserTelemetry(telemetryOption === true ? undefined : telemetryOption);
  }
  return mount(AppShell, { target });
}

mountPortal(document.getElementById('app'));
