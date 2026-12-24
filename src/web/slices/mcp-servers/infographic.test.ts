import { describe, expect, it } from 'vitest';
import type { McpServerRow } from '../../../shared/slices/mcp-servers/schemas.js';
import { activeLifecycleStep, summarizeMcpFleet } from './infographic.js';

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
  it('starts with no servers or tools', () => {
    const summary = summarizeMcpFleet([]);
    expect(summary.totalServers).toBe(0);
    expect(summary.totalTools).toBe(0);
  });

  it('counts only the configured servers, their tools, secrets and outstanding reviews', () => {
    const summary = summarizeMcpFleet([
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
      totalServers: 3,
      totalTools: 13,
      listedTools: 8,
      declaredTools: 5,
      totalSecrets: 2,
      readySecrets: 1,
      reviewCount: 2,
      incompleteCount: 1,
      readyCount: 0,
    });
  });

  it('derives the active lifecycle step from real fleet readiness', () => {
    expect(activeLifecycleStep(summarizeMcpFleet([]))).toBe(1);
    expect(activeLifecycleStep(summarizeMcpFleet([makeRow('docs', { incomplete: true })]))).toBe(2);
    expect(activeLifecycleStep(summarizeMcpFleet([makeRow('sentry', { reviewPending: true })]))).toBe(3);
    expect(activeLifecycleStep(summarizeMcpFleet([
      makeRow('docs', { transport: 'local' }),
      makeRow('linear', { transport: 'http' }),
    ]))).toBeNull();
  });
});
