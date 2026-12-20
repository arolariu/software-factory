import { beginRead } from '../../../../shell/http/pending.js';
import { readWorkspace } from '../../../../slices/issues/brainstorm-api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends, params }: Pick<PageLoadEvent, 'depends' | 'params'>) {
  depends('factory:brainstorm');
  return { read: beginRead(signal => readWorkspace(params.brainstormId, signal)) };
}
