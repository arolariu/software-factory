import { readLibrary } from '../../../slices/issues/brainstorm-api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:brainstorms');
  return { read: readLibrary };
}
