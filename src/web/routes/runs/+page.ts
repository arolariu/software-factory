import { beginRead } from '../../shell/http/pending.js';
import { readRunsPage } from '../../slices/runs/page-reads.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:runs');
  return { read: beginRead(readRunsPage) };
}
