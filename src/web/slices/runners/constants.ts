import type { RelayMode, RunnerSummaryDto } from '../../../shared/slices/runners/schemas.js';

/** Telemetry `ui.component` attribute value attached to Runners workspace actions. */
export const RUNNERS_TELEMETRY_COMPONENT = 'RunnersPage' as const;

/** Background refresh interval (ms) for `GET /api/runners` while `RunnersPage` is visible (`10 seconds`). */
export const RUNNERS_POLL_INTERVAL_MS = 10_000;

/** Polling interval (ms) checking active pairing ticket status (`2 seconds`). */
export const PAIRING_POLL_INTERVAL_MS = 2_000;

/** Tick interval (ms) updating the live pairing countdown display (`1 second`). */
export const PAIRING_COUNTDOWN_INTERVAL_MS = 1_000;

/** Polling interval (ms) checking active runner Copilot device-flow status (`2 seconds`). */
export const COPILOT_FLOW_POLL_INTERVAL_MS = 2_000;

/** Maximum endpoint ID length rendered unshortened before collapsing to `abcd…wxyz`. */
export const ENDPOINT_SHORT_MAX_LENGTH = 12;

/** Selectable relay mode radio options displayed in `RelaySettings.svelte`. */
export const RELAY_MODE_OPTIONS: readonly { readonly id: RelayMode; readonly label: string }[] = [
  { id: 'none', label: 'Direct only (same host / LAN)' },
  { id: 'n0', label: 'n0 public relay (development)' },
  { id: 'url', label: 'Custom iroh-relay URL' },
];

/** Human-readable operating system labels for `RunnerSummaryDto['platform']`. */
export const RUNNER_PLATFORM_LABELS: Readonly<Record<RunnerSummaryDto['platform'], string>> = {
  windows: 'Windows',
  macos: 'macOS',
  linux: 'Linux',
};

/** Actionable user-facing problem messages mapped from `RunnerApiError.code`. */
export const RUNNER_PROBLEM_MESSAGES: Readonly<Record<string, string>> = {
  AUTH_REQUIRED: 'Sign in from Settings to manage runners.',
  ACCESS_DENIED: 'Only the instance owner can manage runners.',
  SETTINGS_CHANGED: 'Settings changed elsewhere. Reload and try again.',
  CAPABILITY_UNAVAILABLE: 'The BYOC gateway is unavailable right now.',
};

/** Toast confirmation message shown after saving BYOC relay/concurrency settings. */
export const BYOC_SETTINGS_SAVED_TOAST = 'BYOC settings saved.';

/** Stale-version conflict message shown when saving BYOC settings hits `SETTINGS_CHANGED`. */
export const BYOC_SETTINGS_CHANGED_MESSAGE = 'Settings changed elsewhere. Reload and try again.';

/** Fallback inline alert message shown when saving BYOC settings fails unexpectedly. */
export const BYOC_SETTINGS_ERROR_FALLBACK = 'Could not save BYOC settings.';
