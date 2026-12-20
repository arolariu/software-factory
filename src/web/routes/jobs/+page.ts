import { beginRead } from '../../shell/http/pending.js';
import { listJobs } from '../../slices/jobs/api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:jobs');
  return { read: beginRead(listJobs) };
}
