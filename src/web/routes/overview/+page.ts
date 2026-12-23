import type { AnalyticsTimeRange } from '../../../shared/slices/insights/analytics.js';
import { readOverview } from '../../slices/runs/control-room-client.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:overview');
  return { read: (range: AnalyticsTimeRange, scope: string | null) => readOverview(range, scope) };
}
