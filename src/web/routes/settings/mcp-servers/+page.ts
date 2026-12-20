import { listMcpServers } from '../../../slices/mcp-servers/api.js';
import type { PageLoadEvent } from './$types';

export function load({ depends }: Pick<PageLoadEvent, 'depends'>) {
  depends('factory:mcp-servers');
  return { read: (...args: Parameters<typeof listMcpServers>) => listMcpServers(...args) };
}
