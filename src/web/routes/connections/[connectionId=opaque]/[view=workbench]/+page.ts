import { workbenchSource } from '../../../../slices/workbench/api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends, params }: Pick<PageLoadEvent, 'depends' | 'params'>) {
  depends('factory:workbench');
  const { connectionId, view } = params;
  return workbenchSource(connectionId, view === 'runs' || view === 'pull-requests' ? view : 'issues');
}
