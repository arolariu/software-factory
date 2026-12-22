import type { McpServerRow } from '../../../shared/slices/mcp-servers/schemas.js';

export type McpFleetSummary = ReturnType<typeof summarizeMcpFleet>;

export function summarizeMcpFleet(servers: readonly McpServerRow[]) {
  let listedTools = 0;
  let declaredTools = 0;
  let totalSecrets = 0;
  let readySecrets = 0;
  let reviewCount = 0;
  let incompleteCount = 0;
  let readyCount = 0;
  for (const server of servers) {
    if (server.tools.source === 'listed') listedTools += server.tools.count;
    if (server.tools.source === 'declared') declaredTools += server.tools.count;
    totalSecrets += server.secrets.total;
    readySecrets += server.secrets.ready;
    if (server.reviewPending || server.listingNeeded) reviewCount += 1;
    if (server.incomplete) incompleteCount += 1;
    if (!server.reviewPending && !server.listingNeeded && !server.incomplete) readyCount += 1;
  }
  return {
    totalServers: servers.length,
    totalTools: listedTools + declaredTools,
    listedTools,
    declaredTools,
    totalSecrets,
    readySecrets,
    reviewCount,
    incompleteCount,
    readyCount,
  };
}

export function activeLifecycleStep(summary: McpFleetSummary): 1 | 2 | 3 | null {
  if (summary.totalServers === 0) return 1;
  if (summary.incompleteCount > 0) return 2;
  if (summary.reviewCount > 0) return 3;
  return null;
}
