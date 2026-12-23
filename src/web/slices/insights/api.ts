import { readPortal } from '../../shell/http/client.js';
import type { Read } from '../../shell/http/pending.js';
import type { AnalyticsTimeRange } from '../../../shared/slices/insights/analytics.js';
import { INSIGHTS_API_PATH, INSIGHTS_REQUEST_TIMEOUT_MS } from './constants.js';
import type { InsightsSummary } from './model.js';

export function readInsights(range: AnalyticsTimeRange, scope: string | null): Read<InsightsSummary> {
  const params = new URLSearchParams({ range });
  if (scope !== null) params.set('repoId', scope);
  return async (signal) => {
    const request = new AbortController();
    let timeout: ReturnType<typeof setTimeout>;
    try {
      return await Promise.race([
        readPortal<InsightsSummary>(`${INSIGHTS_API_PATH}?${params}`, AbortSignal.any([signal, request.signal])),
        new Promise<never>((_, reject) => {
          timeout = setTimeout(() => {
            request.abort();
            reject(new Error('Insights request timed out'));
          }, INSIGHTS_REQUEST_TIMEOUT_MS);
        }),
      ]);
    } finally {
      clearTimeout(timeout!);
    }
  };
}
