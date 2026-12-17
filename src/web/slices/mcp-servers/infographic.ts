import { TOOL_WARNING_THRESHOLD } from '../../../shared/slices/loadouts/constants.js';
import type { McpServerRow } from '../../../shared/slices/mcp-servers/schemas.js';
import { MCP_ROLE_PIPS } from './constants.js';

/** Visual segment kind rendered in the 25-slot MCP fleet tool-mix bar. */
export type GaugeSegment = 'builtin' | 'listed' | 'declared' | 'empty';

/** Aggregated counts, readiness flags, and gauge segments across configured MCP servers. */
export interface McpFleetSummary {
  totalServers: number;
  totalTools: number;
  builtInTools: number;
  listedTools: number;
  declaredTools: number;
  totalSecrets: number;
  readySecrets: number;
  reviewCount: number;
  incompleteCount: number;
  readyCount: number;
  transports: {
    builtin: number;
    remote: number;
    local: number;
  };
  segments: readonly GaugeSegment[];
}

/** Visual circuit diagram state rendered in `McpTelemetryRibbon` for the fleet or active server. */
export interface GatewayCircuitState {
  mode: 'builtin' | 'remote' | 'local' | 'fleet';
  headline: string;
  callSample: string;
  shimNote: string;
  gatewayBadge: string;
  serverTitle: string;
  serverNote: string;
  needsDecision: boolean;
  secretBlocked: boolean;
  shimFill: string;
  shimStroke: string;
  shimInk: string;
  gatewayFill: string;
  gatewayStroke: string;
  gatewayTitle: string;
  gatewayInk: string;
}

/** Compact role badge pip displayed on built-in declared tools. */
export interface RolePip {
  code: 'P' | 'I' | 'R';
  label: string;
}

/** Derives which step (`1..4`) of the BYOC gateway lifecycle spine is currently highlighted. */
export function activeLifecycleStep(summary: McpFleetSummary): 1 | 2 | 3 | 4 {
  if (summary.incompleteCount > 0) return 2;
  if (summary.reviewCount > 0) return 3;
  if (summary.totalServers > 1) return 4;
  return 1;
}

/** Maps a declared tool's allowed BYOC roles onto compact `P`/`I`/`R` pips. */
export function rolePips(roles: readonly ('planner' | 'implementer' | 'reviewer')[] | undefined): RolePip[] {
  if (!roles || roles.length === 0) return [];
  return roles.map((role) => MCP_ROLE_PIPS[role]);
}

function buildSegments(builtInTools: number, listedTools: number, declaredTools: number): GaugeSegment[] {
  const total = builtInTools + listedTools + declaredTools;
  const segments: GaugeSegment[] = [];
  if (total === 0) {
    return Array.from({ length: TOOL_WARNING_THRESHOLD }, () => 'empty');
  }

  let builtInSlots: number;
  let listedSlots: number;
  let declaredSlots: number;

  if (total <= TOOL_WARNING_THRESHOLD) {
    builtInSlots = builtInTools;
    listedSlots = listedTools;
    declaredSlots = declaredTools;
  } else {
    const reserveForOthers = (listedTools > 0 ? 1 : 0) + (declaredTools > 0 ? 1 : 0);
    builtInSlots =
      builtInTools > 0
        ? Math.min(
            TOOL_WARNING_THRESHOLD - reserveForOthers,
            Math.max(1, Math.round((builtInTools / total) * TOOL_WARNING_THRESHOLD)),
          )
        : 0;
    const reserveForDeclared = declaredTools > 0 ? 1 : 0;
    const remainingAfterBuiltIn = TOOL_WARNING_THRESHOLD - builtInSlots;
    listedSlots =
      listedTools > 0
        ? Math.min(
            remainingAfterBuiltIn - reserveForDeclared,
            Math.max(1, Math.round((listedTools / total) * TOOL_WARNING_THRESHOLD)),
          )
        : 0;
    declaredSlots = declaredTools > 0 ? Math.max(1, TOOL_WARNING_THRESHOLD - builtInSlots - listedSlots) : 0;
  }

  for (let i = 0; i < builtInSlots; i += 1) segments.push('builtin');
  for (let i = 0; i < listedSlots; i += 1) segments.push('listed');
  for (let i = 0; i < declaredSlots; i += 1) segments.push('declared');
  while (segments.length < TOOL_WARNING_THRESHOLD) segments.push('empty');
  return segments;
}

/** Summarizes tool counts, secret readiness, review queues, and gauge segments across `servers`. */
export function summarizeMcpFleet(servers: readonly McpServerRow[]): McpFleetSummary {
  let builtInTools = 0;
  let listedTools = 0;
  let declaredTools = 0;
  let totalSecrets = 0;
  let readySecrets = 0;
  let reviewCount = 0;
  let incompleteCount = 0;
  let readyCount = 0;
  const transports = { builtin: 0, remote: 0, local: 0 };

  for (const server of servers) {
    if (server.transport === 'builtin') {
      transports.builtin += 1;
      builtInTools += server.tools.count;
    } else if (server.transport === 'local') {
      transports.local += 1;
      declaredTools += server.tools.count;
    } else {
      transports.remote += 1;
      if (server.tools.source === 'listed') listedTools += server.tools.count;
      else declaredTools += server.tools.count;
    }

    totalSecrets += server.secrets.total;
    readySecrets += server.secrets.ready;

    if (server.reviewPending || server.listingNeeded) reviewCount += 1;
    if (server.incomplete) incompleteCount += 1;
    if (!server.reviewPending && !server.listingNeeded && !server.incomplete) readyCount += 1;
  }

  const totalTools = builtInTools + listedTools + declaredTools;
  return {
    totalServers: servers.length,
    totalTools,
    builtInTools,
    listedTools,
    declaredTools,
    totalSecrets,
    readySecrets,
    reviewCount,
    incompleteCount,
    readyCount,
    transports,
    segments: buildSegments(builtInTools, listedTools, declaredTools),
  };
}

function circuitColors(mode: GatewayCircuitState['mode'], needsDecision: boolean, secretBlocked: boolean) {
  const shim =
    mode === 'builtin'
      ? { shimFill: '#e9e7fb', shimStroke: '#413a9d', shimInk: '#413a9d' }
      : { shimFill: '#ffffff', shimStroke: '#2f5fa7', shimInk: '#234a8c' };
  const gateway = needsDecision
    ? { gatewayFill: '#fff0d7', gatewayStroke: '#c27a1a', gatewayTitle: '#81410e', gatewayInk: '#81410e' }
    : secretBlocked
      ? { gatewayFill: '#fce8ea', gatewayStroke: '#bc2634', gatewayTitle: '#bc2634', gatewayInk: '#bc2634' }
      : { gatewayFill: '#413a9d', gatewayStroke: '#413a9d', gatewayTitle: '#ffffff', gatewayInk: '#e9e7fb' };
  return { ...shim, ...gateway };
}

/** Computes the BYOC Factory MCP gateway circuit visualization state for `active` (or fleet overview when `undefined`). */
export function gatewayCircuitState(active: McpServerRow | undefined): GatewayCircuitState {
  if (!active) {
    return {
      mode: 'fleet',
      headline: 'Zero-leak Factory MCP gateway (BYOC runs)',
      callSample: 'server__tool()',
      shimNote: 'No keys on runner',
      gatewayBadge: 'Vault inject · SHA-256 pin',
      serverTitle: 'MCP Server',
      serverNote: '60 s · 1 MiB cap',
      needsDecision: false,
      secretBlocked: false,
      ...circuitColors('fleet', false, false),
    };
  }

  const needsDecision = active.reviewPending || active.listingNeeded;
  const secretBlocked = active.incomplete;

  if (active.transport === 'builtin') {
    return {
      mode: 'builtin',
      headline: `Tracing ${active.name} · Built-in runner core`,
      callSample: 'get_run_context()',
      shimNote: 'Served by runner',
      gatewayBadge: 'Role-bound · No secrets',
      serverTitle: 'Factory Core',
      serverNote: `${active.tools.count} declared`,
      needsDecision: false,
      secretBlocked: false,
      ...circuitColors('builtin', false, false),
    };
  }

  if (active.transport === 'local') {
    return {
      mode: 'local',
      headline: `Tracing ${active.name} · Local stdio (sandbox pending)`,
      callSample: `${active.name}__tool()`,
      shimNote: 'No keys on runner',
      gatewayBadge: secretBlocked ? 'Secret missing in Vault' : 'Sandbox unavailable',
      serverTitle: 'Local stdio',
      serverNote: 'Pending sandbox',
      needsDecision,
      secretBlocked,
      ...circuitColors('local', needsDecision, secretBlocked),
    };
  }

  return {
    mode: 'remote',
    headline: `Tracing ${active.name} · Guarded ${active.transport.toUpperCase()}`,
    callSample: `${active.name}__tool()`,
    shimNote: 'No keys on runner',
    gatewayBadge: needsDecision
      ? 'Review pending diff'
      : secretBlocked
        ? 'Secret missing in Vault'
        : 'Vault header · Hash pin',
    serverTitle: active.transport.toUpperCase(),
    serverNote: 'Public HTTPS',
    needsDecision,
    secretBlocked,
    ...circuitColors('remote', needsDecision, secretBlocked),
  };
}
