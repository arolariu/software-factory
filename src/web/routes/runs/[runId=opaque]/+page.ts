import { beginRead } from '../../../shell/http/pending.js';
import { readDetailPage } from '../../../slices/runs/page-reads.js';
import type { PageLoadEvent } from './$types';

export function load({ depends, params }: Pick<PageLoadEvent, 'depends' | 'params'>) {
  depends('factory:run');
  return { read: beginRead(readDetailPage(params.runId)) };
}
