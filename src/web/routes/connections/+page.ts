import { workbenchSource } from '../../slices/workbench/api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:workbench');
  return workbenchSource(null);
}
