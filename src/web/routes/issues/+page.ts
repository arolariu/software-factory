import { readIssueQueue } from '../../slices/issues/model.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:issues');
  return { read: (...args: Parameters<typeof readIssueQueue>) => readIssueQueue(...args) };
}
