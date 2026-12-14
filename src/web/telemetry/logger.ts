import {
  getBrowserTelemetry,
  normalizeBrowserError,
  sanitizeBrowserAttrs,
} from './bootstrap.js';

export { normalizeBrowserError } from './bootstrap.js';

export function logUiEvent(
  level: 'debug' | 'info' | 'warn' | 'error',
  event: string,
  attrs?: Record<string, string | number | boolean>,
  error?: unknown,
): void {
  const telemetry = getBrowserTelemetry();
  if (!telemetry || !telemetry.enabled) return;

  const safeError = error !== undefined ? normalizeBrowserError(error, 'UI_ERROR') : undefined;
  telemetry.recordLog({
    level,
    event,
    attrs: sanitizeBrowserAttrs(attrs ?? {}),
    ...(safeError ? { error: safeError } : {}),
  });
}
