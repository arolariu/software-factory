import {
  getBrowserTelemetry,
  normalizeBrowserError,
  sanitizeBrowserAttrs,
} from './bootstrap/bootstrap.js';

export { normalizeBrowserError } from './bootstrap/bootstrap.js';

/**
 * Records a sanitized structured UI log event correlated with the active browser trace context when telemetry is enabled.
 */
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
