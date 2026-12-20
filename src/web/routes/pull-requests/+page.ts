import { fetchScopedPullsSnapshot } from '../../slices/pull-requests/api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:pulls');
  return { read: (...args: Parameters<typeof fetchScopedPullsSnapshot>) => fetchScopedPullsSnapshot(...args) };
}
