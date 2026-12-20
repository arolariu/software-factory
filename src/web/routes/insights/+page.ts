import { readInsights } from '../../slices/insights/api.js';
import type { TimeRange } from '../../slices/runs/types.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:insights');
  return { read: (range: TimeRange, scope: string | null) => readInsights(range, scope) };
}
