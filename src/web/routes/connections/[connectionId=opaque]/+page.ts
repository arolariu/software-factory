import { workbenchSource } from '../../../slices/workbench/api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends, params }: Pick<PageLoadEvent, 'depends' | 'params'>) {
  depends('factory:workbench');
  return workbenchSource(params.connectionId);
}
