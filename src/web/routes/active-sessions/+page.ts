import { beginRead } from '../../shell/http/pending.js';
import { readSessionReport } from '../../slices/tasks/report-read.svelte.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:active-sessions');
  return { read: beginRead(readSessionReport) };
}
