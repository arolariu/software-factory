import { readOverview, type TimeRange } from '../../slices/runs/control-room-client.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:overview');
  return { read: (range: TimeRange, scope: string | null) => readOverview(range, scope) };
}
