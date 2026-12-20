import type { PluginPage } from '../../../shared/slices/plugins/schemas.js';
import type { RegisterRead } from '../../shell/http/register-read.svelte.js';
import { listPlugins } from '../../slices/plugins/api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:plugins');
  const read: RegisterRead<PluginPage> = (archived, cursor, signal, ctx) =>
    listPlugins({ archived, ...(cursor ? { cursor } : {}) }, signal, ctx);
  return { read };
}
