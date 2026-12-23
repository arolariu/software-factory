import { readInsights } from '../../slices/insights/api.js';
import type { AnalyticsTimeRange } from '../../../shared/slices/insights/analytics.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:insights');
  return { read: (range: AnalyticsTimeRange, scope: string | null) => readInsights(range, scope) };
}
