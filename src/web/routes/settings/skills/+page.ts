import { listSkills } from '../../../slices/skills/api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:skills');
  return { read: (...args: Parameters<typeof listSkills>) => listSkills(...args) };
}
