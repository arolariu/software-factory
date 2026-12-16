import { describe, expect, it } from 'vitest';
import { TOOL_WARNING_THRESHOLD } from '../../../shared/slices/loadouts/constants.js';
import type { McpServerRow } from '../../../shared/slices/mcp-servers/schemas.js';
import { activeLifecycleStep, gatewayCircuitState, rolePips, summarizeMcpFleet } from './infographic.js';

const at = '2026-12-13T12:00:00.000Z';
const makeRow = (name: string, extra: Partial<McpServerRow> = {}): McpServerRow => ({
  id: `${name}-id`,
  name,
  origin: 'owner',
  archived: false,
  latestVersion: 1,
  transport: 'http',
  target: `https://${name}.example`,
  tools: { count: 0, source: 'none' },
  secrets: { total: 0, ready: 0 },
  reviewPending: false,
  incomplete: false,
  listingNeeded: false,
  updatedAt: at,
  ...extra,
});

describe('mcp-servers infographic', () => {
  it('summarizes an empty fleet with 25 empty gauge segments', () => {
    const summary = summarizeMcpFleet([]);
    expect(summary.totalServers).toBe(0);
    expect(summary.totalTools).toBe(0);
    expect(summary.segments).toHaveLength(TOOL_WARNING_THRESHOLD);
    expect(summary.segments.every((slot) => slot === 'empty')).toBe(true);
  });

  it('summarizes mixed transports, secrets, review flags, and exact gauge segments below the warning threshold', () => {
    const summary = summarizeMcpFleet([
      makeRow('software-factory', { origin: 'builtin', transport: 'builtin', tools: { count: 6, source: 'declared' } }),
      makeRow('sentry', {
        transport: 'http', tools: { count: 8, source: 'listed' }, secrets: { total: 1, ready: 1 }, reviewPending: true,
      }),
      makeRow('docs', {
        transport: 'local', tools: { count: 3, source: 'declared' }, secrets: { total: 1, ready: 0 }, incomplete: true,
      }),
      makeRow('notes', {
        transport: 'sse', tools: { count: 2, source: 'declared' }, listingNeeded: true,
      }),
    ]);

    expect(summary).toMatchObject({
      totalServers: 4,
      totalTools: 19,
      builtInTools: 6,
      listedTools: 8,
      declaredTools: 5,
      totalSecrets: 2,
      readySecrets: 1,
      reviewCount: 2,
      incompleteCount: 1,
      readyCount: 1,
      transports: { builtin: 1, remote: 2, local: 1 },
    });
    expect(summary.segments.filter((slot) => slot === 'builtin')).toHaveLength(6);
    expect(summary.segments.filter((slot) => slot === 'listed')).toHaveLength(8);
    expect(summary.segments.filter((slot) => slot === 'declared')).toHaveLength(5);
    expect(summary.segments.filter((slot) => slot === 'empty')).toHaveLength(6);
  });

  it('scales gauge segments proportionally above the role warning threshold', () => {
    const summary = summarizeMcpFleet([
      makeRow('software-factory', { origin: 'builtin', transport: 'builtin', tools: { count: 20, source: 'declared' } }),
      makeRow('sentry', { transport: 'http', tools: { count: 20, source: 'listed' } }),
      makeRow('docs', { transport: 'local', tools: { count: 10, source: 'declared' } }),
    ]);

    expect(summary.segments).toHaveLength(TOOL_WARNING_THRESHOLD);
    expect(summary.segments.includes('empty')).toBe(false);
    expect(summary.segments.includes('builtin')).toBe(true);
    expect(summary.segments.includes('listed')).toBe(true);
    expect(summary.segments.includes('declared')).toBe(true);
  });

  it('clamps rounded proportions when tiny categories round up past 25 slots', () => {
    const summary = summarizeMcpFleet([
      makeRow('software-factory', { origin: 'builtin', transport: 'builtin', tools: { count: 24, source: 'declared' } }),
      makeRow('sentry', { transport: 'http', tools: { count: 2, source: 'listed' } }),
    ]);
    expect(summary.segments).toHaveLength(TOOL_WARNING_THRESHOLD);

    const declaredOnly = summarizeMcpFleet([
      makeRow('docs', { transport: 'local', tools: { count: 30, source: 'declared' } }),
    ]);
    expect(declaredOnly.segments.every((slot) => slot === 'declared')).toBe(true);
  });

  it('computes honest gateway circuit states for fleet, builtin, local, and remote servers', () => {
    expect(gatewayCircuitState(undefined)).toMatchObject({ mode: 'fleet', needsDecision: false, secretBlocked: false });

    const builtIn = makeRow('software-factory', { origin: 'builtin', transport: 'builtin', tools: { count: 6, source: 'declared' } });
    expect(gatewayCircuitState(builtIn)).toMatchObject({
      mode: 'builtin', callSample: 'get_run_context()', serverNote: '6 declared',
    });

    const localReady = makeRow('docs', { transport: 'local' });
    expect(gatewayCircuitState(localReady)).toMatchObject({ mode: 'local', gatewayBadge: 'Sandbox unavailable', secretBlocked: false });

    const localBlocked = makeRow('docs', { transport: 'local', incomplete: true });
    expect(gatewayCircuitState(localBlocked)).toMatchObject({ mode: 'local', gatewayBadge: 'Secret missing in Vault', secretBlocked: true });

    const remoteReady = makeRow('linear', { transport: 'http' });
    expect(gatewayCircuitState(remoteReady)).toMatchObject({ mode: 'remote', gatewayBadge: 'Vault header · Hash pin' });

    const remoteReview = makeRow('sentry', { transport: 'http', reviewPending: true });
    expect(gatewayCircuitState(remoteReview)).toMatchObject({ mode: 'remote', gatewayBadge: 'Review pending diff', needsDecision: true });

    const remoteBlocked = makeRow('sentry', { transport: 'sse', incomplete: true });
    expect(gatewayCircuitState(remoteBlocked)).toMatchObject({
      mode: 'remote', serverTitle: 'SSE', gatewayBadge: 'Secret missing in Vault', secretBlocked: true,
    });
  });

  it('maps declared role scopes to concise pips', () => {
    expect(rolePips(undefined)).toEqual([]);
    expect(rolePips([])).toEqual([]);
    expect(rolePips(['planner', 'implementer', 'reviewer'])).toEqual([
      { code: 'P', label: 'Planner' },
      { code: 'I', label: 'Implementer' },
      { code: 'R', label: 'Reviewer' },
    ]);
  });

  it('derives the active lifecycle step from real fleet readiness', () => {
    expect(activeLifecycleStep(summarizeMcpFleet([]))).toBe(1);
    expect(activeLifecycleStep(summarizeMcpFleet([makeRow('software-factory', { transport: 'builtin' })]))).toBe(1);
    expect(activeLifecycleStep(summarizeMcpFleet([makeRow('docs', { incomplete: true })]))).toBe(2);
    expect(activeLifecycleStep(summarizeMcpFleet([makeRow('sentry', { reviewPending: true })]))).toBe(3);
    expect(activeLifecycleStep(summarizeMcpFleet([
      makeRow('software-factory', { transport: 'builtin' }),
      makeRow('linear', { transport: 'http' }),
    ]))).toBe(4);
  });
});
