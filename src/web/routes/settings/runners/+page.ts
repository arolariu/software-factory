import { beginRead } from '../../../shell/http/pending.js';
import { readRunners } from '../../../slices/runners/api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:runners');
  return { read: beginRead(readRunners) };
}
