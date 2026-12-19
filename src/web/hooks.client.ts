import type { HandleClientError } from '@sveltejs/kit/hooks';
import { initBrowserTelemetry } from './shell/telemetry/bootstrap/bootstrap.js';
import { logUiEvent } from './shell/telemetry/logger.js';

export function init(): void {
  initBrowserTelemetry();
}

export const handleError: HandleClientError = ({ kind, error }) => {
  const status = kind === 'unknown' ? 500 : error.status;
  logUiEvent('error', 'UI_ROUTE_FAILED', { 'http.response.status_code': status });
  return { status, message: 'This view could not load.' };
};
