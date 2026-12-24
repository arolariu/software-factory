import type { AgentPage } from '../../../../shared/slices/agents/schemas.js';
import type { RegisterRead } from '../../../shell/http/register-read.svelte.js';
import { listAgents } from '../../../slices/agents/api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:agents');
  const read: RegisterRead<AgentPage> = (_, cursor, signal, ctx) => listAgents(cursor, signal, ctx);
  return { read };
}
