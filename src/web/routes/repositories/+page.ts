import { beginRead } from '../../shell/http/pending.js';
import { readRepositories } from '../../slices/repositories/api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends, parent }: Pick<PageLoadEvent, 'depends' | 'parent'>) {
  depends('factory:repositories');
  const layout = parent();
  return { read: beginRead(async (signal) => readRepositories((await layout).session, signal)) };
}
