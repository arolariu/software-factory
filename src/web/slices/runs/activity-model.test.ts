import { describe, expect, it } from 'vitest';
import type { RunActivityEventDto } from '../../../shared/slices/runs/schemas.js';
import {
  buildActivityTimeline,
  sortActivityEventsChronologically,
  surroundingEvents,
  type FoldedActivityNode,
} from './activity-model.js';

function makeEvent(
  seq: number,
  overrides: Partial<RunActivityEventDto> = {},
): RunActivityEventDto {
  return {
    seq,
    eventId: `sdk:evt-${seq}`,
    parentEventId: null,
    pieceId: 'piece-1',
    sessionRowId: 'sess-1',
    runtimeSource: 'factory_managed',
    sdkType: 'session.info',
    category: 'lifecycle',
    level: 'info',
    status: 'info',
    title: `Event ${seq}`,
    occurredAt: new Date(Date.UTC(2026, 11, 13, 14, 0, seq)).toISOString(),
    payload: {},
    ...overrides,
  };
}

it('includes two chronological neighbors and the scoped parent without duplicating events', () => {
  const rows = Array.from({ length: 14 }, (_, i) => makeEvent(i + 1, i === 9 ? { parentEventId: 'sdk:evt-2' } : {}));
  expect(surroundingEvents([rows[1]!, ...rows.toReversed()], 10).map((e) => e.seq)).toEqual([2, 8, 9, 10, 11, 12]);
  expect(surroundingEvents(rows.slice(8), 10).map((e) => e.seq)).toEqual([9, 10, 11, 12]);
  expect(surroundingEvents(rows, 1).map((e) => e.seq)).toEqual([1, 2, 3]);
  expect(surroundingEvents(rows, 99)).toEqual([]);
});

function collectAllKeys(nodes: readonly FoldedActivityNode[]): string[] {
  const keys: string[] = [];
  const visit = (list: readonly FoldedActivityNode[]): void => {
    for (const node of list) {
      keys.push(node.key);
      visit(node.children);
    }
  };
  visit(nodes);
  return keys;
}

describe('buildActivityTimeline', () => {
  it('keeps the last meaningful title on a filtered completion and resolves a late subagent parent within its session', () => {
    const timeline = buildActivityTimeline([
      makeEvent(1, { eventId: 'tool:t', sdkType: 'tool.execution_start', title: 'Original check' }),
      makeEvent(2, { eventId: 'tool:t', sdkType: 'tool.execution_progress', title: 'Intermediate progress' }),
      makeEvent(3, { eventId: 'tool:t', sdkType: 'tool.execution_complete', title: '' }),
      makeEvent(4, { parentEventId: 'subagent:t', title: 'Linked check' }),
      makeEvent(5, { sessionRowId: 'sess-2', parentEventId: 'subagent:t', title: 'Other session' }),
    ]);
    expect(timeline.map((entry) => entry.title)).toEqual(['Original check', 'Other session']);
    expect(timeline[0]?.children.map((entry) => entry.title)).toEqual(['Linked check']);
  });

  it('returns an empty array for empty input without mutating input arrays', () => {
    const input: RunActivityEventDto[] = [];
    expect(buildActivityTimeline(input)).toEqual([]);
  });

  it('folds paired tool start/progress/complete events with durationMs, final status/level, and merged payload', () => {
    const start = makeEvent(1, {
      eventId: 'tool:call-1',
      sdkType: 'tool.execution_start',
      category: 'tool',
      level: 'info',
      status: 'running',
      title: 'powershell · started',
      occurredAt: '2026-12-13T14:00:01.000Z',
      payload: {
        toolName: 'powershell',
        arguments: { command: 'npm test' },
        argumentsSummary: '{"command":"npm test"}',
      },
    });
    const output = makeEvent(2, {
      eventId: 'tool:call-1',
      sdkType: 'tool.shell_output',
      category: 'tool',
      level: 'trace',
      status: 'running',
      title: 'tool.shell_output · stdout',
      occurredAt: '2026-12-13T14:00:01.250Z',
      payload: {
        stream: 'stdout',
        detail: 'FAIL tests',
      },
    });
    const complete = makeEvent(3, {
      eventId: 'tool:call-1',
      sdkType: 'tool.execution_complete',
      category: 'tool',
      level: 'error',
      status: 'failed',
      title: 'powershell failed',
      occurredAt: '2026-12-13T14:00:02.500Z',
      payload: {
        success: false,
        result: { exitCode: 1 },
        error: { code: 'EXIT_1', message: 'Tests failed' },
      },
    });

    // Pass out-of-order and with a duplicate seq to verify sorting & deduplication
    const input = [complete, start, output, start];
    const snapshot = [...input];
    const tree = buildActivityTimeline(input);

    expect(input).toEqual(snapshot);
    expect(tree).toHaveLength(1);
    const node = tree[0]!;
    expect(node).toMatchObject({
      key: 'factory_managed:sess-1:tool:call-1',
      eventId: 'tool:call-1',
      parentEventId: null,
      orphanParentId: null,
      firstSeq: 1,
      lastSeq: 3,
      startedAt: '2026-12-13T14:00:01.000Z',
      endedAt: '2026-12-13T14:00:02.500Z',
      durationMs: 1500,
      level: 'error',
      category: 'tool',
      status: 'failed',
      sdkType: 'tool.execution_complete',
      title: 'powershell failed',
      pieceId: 'piece-1',
      sessionRowId: 'sess-1',
      runtimeSource: 'factory_managed',
    });
    expect(node.payload).toMatchObject({
      toolName: 'powershell',
      arguments: { command: 'npm test' },
      argumentsSummary: '{"command":"npm test"}',
      success: false,
      result: { exitCode: 1 },
      error: { code: 'EXIT_1', message: 'Tests failed' },
    });
    expect(node.rawEvents.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it('folds subagent, hook, permission, and compaction event pairs and prefers explicit payload durationMs', () => {
    const events: RunActivityEventDto[] = [
      // Sub-agent pair with explicit payload durationMs
      makeEvent(1, {
        eventId: 'subagent:sub-1',
        sdkType: 'subagent.started',
        category: 'subagent',
        level: 'info',
        status: 'running',
        title: 'Sub-agent started · Explore',
        occurredAt: '2026-12-13T14:00:01.000Z',
        payload: { agentName: 'explore' },
      }),
      makeEvent(2, {
        eventId: 'subagent:sub-1',
        sdkType: 'subagent.completed',
        category: 'subagent',
        level: 'info',
        status: 'succeeded',
        title: 'Sub-agent completed · Explore',
        occurredAt: '2026-12-13T14:00:06.000Z',
        payload: { durationMs: 4200, totalToolCalls: 3 },
      }),
      // Hook pair
      makeEvent(3, {
        eventId: 'hook:h-1',
        sdkType: 'hook.start',
        category: 'hook',
        level: 'debug',
        status: 'running',
        title: 'Hook started',
        occurredAt: '2026-12-13T14:00:07.000Z',
        payload: { hookType: 'preToolUse' },
      }),
      makeEvent(4, {
        eventId: 'hook:h-1',
        sdkType: 'hook.end',
        category: 'hook',
        level: 'debug',
        status: 'succeeded',
        title: 'Hook ended',
        occurredAt: '2026-12-13T14:00:07.050Z',
        payload: { result: 'ok' },
      }),
      // Permission pair (denied -> warn)
      makeEvent(5, {
        eventId: 'perm:p-1',
        sdkType: 'permission.requested',
        category: 'permission',
        level: 'info',
        status: 'running',
        title: 'Permission requested',
        occurredAt: '2026-12-13T14:00:08.000Z',
        payload: { permissionKind: 'shell' },
      }),
      makeEvent(6, {
        eventId: 'perm:p-1',
        sdkType: 'permission.completed',
        category: 'permission',
        level: 'warn',
        status: 'denied',
        title: 'Permission denied',
        occurredAt: '2026-12-13T14:00:08.120Z',
        payload: { decision: 'denied' },
      }),
      // Compaction trio
      makeEvent(7, {
        eventId: 'compaction:c-1',
        sdkType: 'session.compaction_start',
        category: 'context',
        level: 'debug',
        status: 'running',
        title: 'Compaction started',
        occurredAt: '2026-12-13T14:00:09.000Z',
        payload: { beforeTokens: 90000 },
      }),
      makeEvent(8, {
        eventId: 'compaction:c-1',
        sdkType: 'session.compaction_summarized',
        category: 'context',
        level: 'debug',
        status: 'info',
        title: 'Compaction summarized',
        occurredAt: '2026-12-13T14:00:09.500Z',
        payload: { summaryTokens: 8000 },
      }),
      makeEvent(9, {
        eventId: 'compaction:c-1',
        sdkType: 'session.compaction_complete',
        category: 'context',
        level: 'debug',
        status: 'succeeded',
        title: 'Compaction complete',
        occurredAt: '2026-12-13T14:00:10.000Z',
        payload: { afterTokens: 12000 },
      }),
    ];

    const tree = buildActivityTimeline(events);
    expect(tree.map((n) => n.eventId)).toEqual([
      'subagent:sub-1',
      'hook:h-1',
      'perm:p-1',
      'compaction:c-1',
    ]);

    expect(tree[0]).toMatchObject({
      status: 'succeeded',
      durationMs: 4200,
      payload: { agentName: 'explore', durationMs: 4200, totalToolCalls: 3 },
    });
    expect(tree[1]).toMatchObject({
      status: 'succeeded',
      level: 'debug',
      durationMs: 50,
      payload: { hookType: 'preToolUse', result: 'ok' },
    });
    expect(tree[2]).toMatchObject({
      status: 'denied',
      level: 'warn',
      durationMs: 120,
      payload: { permissionKind: 'shell', decision: 'denied' },
    });
    expect(tree[3]).toMatchObject({
      status: 'succeeded',
      durationMs: 1000,
      payload: { beforeTokens: 90000, summaryTokens: 8000, afterTokens: 12000 },
    });
  });

  it('keeps running nodes open without endedAt and preserves start title across trace output chunks', () => {
    const start = makeEvent(1, {
      eventId: 'tool:run-1',
      sdkType: 'tool.execution_start',
      category: 'tool',
      level: 'info',
      status: 'running',
      title: 'bash · started',
      payload: { toolName: 'bash' },
    });
    const chunk = makeEvent(2, {
      eventId: 'tool:run-1',
      sdkType: 'tool.shell_output',
      category: 'tool',
      level: 'trace',
      status: 'running',
      title: 'tool.shell_output · stdout',
      payload: { detail: 'building...' },
    });
    const standaloneComplete = makeEvent(3, {
      eventId: 'tool:orphan-complete',
      sdkType: 'tool.execution_complete',
      category: 'tool',
      level: 'info',
      status: 'succeeded',
      title: 'glob succeeded',
      payload: { durationMs: 18 },
    });

    const tree = buildActivityTimeline([start, chunk, standaloneComplete]);
    expect(tree).toHaveLength(2);
    expect(tree[0]).toMatchObject({
      eventId: 'tool:run-1',
      status: 'running',
      level: 'info',
      title: 'bash · started',
      endedAt: null,
      durationMs: null,
    });
    expect(tree[1]).toMatchObject({
      eventId: 'tool:orphan-complete',
      status: 'succeeded',
      endedAt: null,
      durationMs: 18,
    });
  });

  it('nests child nodes under subagent and tool parents across multiple depths', () => {
    const subagent = makeEvent(1, {
      eventId: 'subagent:sub-1',
      sdkType: 'subagent.started',
      category: 'subagent',
      status: 'running',
      title: 'Explore codebase',
    });
    const outerTool = makeEvent(2, {
      eventId: 'tool:outer-1',
      parentEventId: 'subagent:sub-1',
      sdkType: 'tool.execution_start',
      category: 'tool',
      status: 'running',
      title: 'outer tool',
    });
    const innerTool = makeEvent(3, {
      eventId: 'tool:inner-1',
      parentEventId: 'tool:outer-1',
      sdkType: 'tool.execution_start',
      category: 'tool',
      status: 'succeeded',
      title: 'inner tool',
    });

    const tree = buildActivityTimeline([subagent, outerTool, innerTool]);
    expect(tree).toHaveLength(1);
    expect(tree[0]?.eventId).toBe('subagent:sub-1');
    expect(tree[0]?.orphanParentId).toBeNull();
    expect(tree[0]?.children).toHaveLength(1);
    expect(tree[0]?.children[0]?.eventId).toBe('tool:outer-1');
    expect(tree[0]?.children[0]?.orphanParentId).toBeNull();
    expect(tree[0]?.children[0]?.children).toHaveLength(1);
    expect(tree[0]?.children[0]?.children[0]?.eventId).toBe('tool:inner-1');
    expect(tree[0]?.children[0]?.children[0]?.orphanParentId).toBeNull();
  });

  it('renders an out-of-order child at root with orphanParentId and nests it cleanly once its parent arrives', () => {
    const child = makeEvent(10, {
      eventId: 'tool:child-1',
      parentEventId: 'subagent:sub-1',
      sdkType: 'tool.execution_start',
      category: 'tool',
      status: 'running',
      title: 'glob src/**/*.ts',
    });
    const parent = makeEvent(11, {
      eventId: 'subagent:sub-1',
      parentEventId: null,
      sdkType: 'subagent.started',
      category: 'subagent',
      status: 'running',
      title: 'Sub-agent started · Explore',
    });

    // Before parent arrives: child renders at root with orphanParentId set
    const orphanTree = buildActivityTimeline([child]);
    expect(orphanTree).toHaveLength(1);
    expect(orphanTree[0]?.key).toBe('factory_managed:sess-1:tool:child-1');
    expect(orphanTree[0]?.orphanParentId).toBe('subagent:sub-1');
    expect(orphanTree[0]?.children).toEqual([]);

    // Once parent arrives: child nests under parent.children with orphanParentId = null and zero duplicate keys
    const attachedTree = buildActivityTimeline([child, parent]);
    expect(attachedTree).toHaveLength(1);
    expect(attachedTree[0]?.key).toBe('factory_managed:sess-1:subagent:sub-1');
    expect(attachedTree[0]?.orphanParentId).toBeNull();
    expect(attachedTree[0]?.children).toHaveLength(1);
    expect(attachedTree[0]?.children[0]?.key).toBe('factory_managed:sess-1:tool:child-1');
    expect(attachedTree[0]?.children[0]?.orphanParentId).toBeNull();

    const keys = collectAllKeys(attachedTree);
    expect(keys).toEqual([
      'factory_managed:sess-1:subagent:sub-1',
      'factory_managed:sess-1:tool:child-1',
    ]);
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('breaks self-reference and multi-node parent cycles without dropping nodes or duplicating keys', () => {
    // Self-reference
    const selfNode = makeEvent(1, {
      eventId: 'tool:self',
      parentEventId: 'tool:self',
      title: 'Self referencing',
    });
    const selfTree = buildActivityTimeline([selfNode]);
    expect(selfTree).toHaveLength(1);
    expect(selfTree[0]?.key).toBe('factory_managed:sess-1:tool:self');
    expect(selfTree[0]?.orphanParentId).toBeNull();
    expect(selfTree[0]?.children).toEqual([]);

    // 2-node cycle (A -> B -> A) + 3-node cycle (X -> Y -> Z -> X)
    const a = makeEvent(2, { eventId: 'tool:a', parentEventId: 'tool:b' });
    const b = makeEvent(3, { eventId: 'tool:b', parentEventId: 'tool:a' });
    const x = makeEvent(4, { eventId: 'subagent:x', parentEventId: 'subagent:z' });
    const y = makeEvent(5, { eventId: 'subagent:y', parentEventId: 'subagent:x' });
    const z = makeEvent(6, { eventId: 'subagent:z', parentEventId: 'subagent:y' });

    const cycleTree = buildActivityTimeline([a, b, x, y, z]);
    const keys = collectAllKeys(cycleTree);
    expect(keys).toHaveLength(5);
    expect(new Set(keys)).toEqual(
      new Set([
        'factory_managed:sess-1:tool:a',
        'factory_managed:sess-1:tool:b',
        'factory_managed:sess-1:subagent:x',
        'factory_managed:sess-1:subagent:y',
        'factory_managed:sess-1:subagent:z',
      ]),
    );
    // Every root in the broken cycle has orphanParentId === null
    for (const root of cycleTree) {
      expect(root.orphanParentId).toBeNull();
    }
  });

  it('handles late progress chunks, missing timestamps, fallback titles, and metadata inherited from later events', () => {
    // Late running chunk after completion must not regress terminal status or endedAt
    const start = makeEvent(1, {
      eventId: 'tool:late',
      parentEventId: null,
      pieceId: null,
      sessionRowId: null,
      sdkType: 'tool.execution_start',
      status: 'running',
      title: 'run · started',
      occurredAt: 'not-a-timestamp',
      payload: { keep: 'yes', ignored: undefined },
    });
    const complete = makeEvent(2, {
      eventId: 'tool:late',
      parentEventId: 'subagent:missing',
      pieceId: 'piece-2',
      sessionRowId: null,
      sdkType: 'tool.execution_complete',
      status: 'succeeded',
      title: 'run succeeded',
      occurredAt: '2026-12-13T14:00:05.000Z',
      payload: { done: true },
    });
    const lateChunk = makeEvent(3, {
      eventId: 'tool:late',
      sessionRowId: null,
      sdkType: 'tool.shell_output',
      level: 'trace',
      status: 'running',
      title: 'tool.shell_output · stdout',
      occurredAt: '2026-12-13T14:00:06.000Z',
    });
    // Progress-only group falls back to last event title
    const progressOnly = makeEvent(4, {
      eventId: 'tool:progress-only',
      sdkType: 'tool.shell_output',
      level: 'trace',
      status: 'running',
      title: 'tool.shell_output · stderr',
    });
    // Paired non-terminal info events use last occurredAt for endedAt
    const info1 = makeEvent(5, {
      eventId: 'compaction:info-only',
      sdkType: 'session.compaction_start',
      status: 'running',
      title: 'Compaction started',
      occurredAt: '2026-12-13T14:00:10.000Z',
    });
    const info2 = makeEvent(6, {
      eventId: 'compaction:info-only',
      sdkType: 'session.compaction_summarized',
      status: 'info',
      title: 'Compaction summarized',
      occurredAt: '2026-12-13T14:00:10.400Z',
    });

    const tree = buildActivityTimeline([start, complete, lateChunk, progressOnly, info1, info2]);
    expect(tree).toHaveLength(3);
    expect(tree[0]).toMatchObject({
      eventId: 'tool:late',
      parentEventId: 'subagent:missing',
      orphanParentId: 'subagent:missing',
      pieceId: 'piece-2',
      sessionRowId: null,
      status: 'succeeded',
      sdkType: 'tool.execution_complete',
      endedAt: '2026-12-13T14:00:05.000Z',
      durationMs: null,
      payload: { keep: 'yes', done: true },
    });
    expect(tree[1]).toMatchObject({
      eventId: 'tool:progress-only',
      title: 'tool.shell_output · stderr',
      endedAt: null,
      durationMs: null,
    });
    expect(tree[2]).toMatchObject({
      eventId: 'compaction:info-only',
      status: 'info',
      endedAt: '2026-12-13T14:00:10.400Z',
      durationMs: 400,
    });
  });

  it('scopes grouping, keys, and parent links by runtimeSource and sessionRowId so reused GitHub tasks stay separate', () => {
    const plannerDone = makeEvent(1, {
      runtimeSource: 'github_managed',
      sessionRowId: 'sess-planner',
      pieceId: null,
      eventId: 'github:task:task-reused',
      sdkType: 'github.task_state',
      category: 'lifecycle',
      status: 'succeeded',
      title: 'GitHub task completed',
    });
    const implRunning = makeEvent(2, {
      runtimeSource: 'github_managed',
      sessionRowId: 'sess-impl',
      pieceId: 'piece-1',
      eventId: 'github:task:task-reused',
      sdkType: 'github.task_state',
      category: 'lifecycle',
      status: 'running',
      title: 'GitHub task in progress',
    });

    const tree = buildActivityTimeline([plannerDone, implRunning]);
    expect(tree).toHaveLength(2);
    expect(tree[0]).toMatchObject({
      key: 'github_managed:sess-planner:github:task:task-reused',
      sessionRowId: 'sess-planner',
      pieceId: null,
      status: 'succeeded',
    });
    expect(tree[1]).toMatchObject({
      key: 'github_managed:sess-impl:github:task:task-reused',
      sessionRowId: 'sess-impl',
      pieceId: 'piece-1',
      status: 'running',
    });
  });

  it('resolves tool:<id> -> subagent:<id> parent alias so late subagent.started adopts earlier children', () => {
    const earlyChild = makeEvent(1, {
      sessionRowId: 'sess-1',
      eventId: 'tool:inner-1',
      parentEventId: 'tool:sub-late',
      sdkType: 'tool.execution_start',
      category: 'tool',
      status: 'running',
      title: 'grep src/',
    });
    const lateSpawn = makeEvent(2, {
      sessionRowId: 'sess-1',
      eventId: 'subagent:sub-late',
      parentEventId: null,
      sdkType: 'subagent.started',
      category: 'subagent',
      status: 'running',
      title: 'Explore repo',
    });

    const adopted = buildActivityTimeline([earlyChild, lateSpawn]);
    expect(adopted).toHaveLength(1);
    expect(adopted[0]?.eventId).toBe('subagent:sub-late');
    expect(adopted[0]?.children).toHaveLength(1);
    expect(adopted[0]?.children[0]?.eventId).toBe('tool:inner-1');
    expect(adopted[0]?.children[0]?.orphanParentId).toBeNull();
  });

  it('supersedes an earlier terminal checks result when a rerun transitions to pending, and sorts Timeline & Raw log chronologically by occurredAt', () => {
    // Checks rerun: failed -> pending must show running pending (not stale failed/endedAt)
    const checksFailed = makeEvent(1, {
      runtimeSource: 'engine',
      sessionRowId: null,
      eventId: 'engine:checks:p1:sha-1',
      sdkType: 'engine.checks_updated',
      category: 'lifecycle',
      level: 'warn',
      status: 'failed',
      title: 'Checks failed (1/2)',
      occurredAt: '2026-12-13T14:00:01.000Z',
    });
    const checksPending = makeEvent(2, {
      runtimeSource: 'engine',
      sessionRowId: null,
      eventId: 'engine:checks:p1:sha-1',
      sdkType: 'engine.checks_updated',
      category: 'lifecycle',
      level: 'info',
      status: 'running',
      title: 'Checks pending (0/2)',
      occurredAt: '2026-12-13T14:00:05.000Z',
    });
    const rerunTree = buildActivityTimeline([checksFailed, checksPending]);
    expect(rerunTree).toHaveLength(1);
    expect(rerunTree[0]).toMatchObject({
      status: 'running',
      level: 'info',
      title: 'Checks pending (0/2)',
      endedAt: null,
      durationMs: null,
    });

    // Late-flushed shell output with higher seq (10) but earlier occurredAt sorts before seq 9 in both Timeline and Raw log
    const laterTimeLowerSeq = makeEvent(9, {
      eventId: 'sdk:later-msg',
      sdkType: 'assistant.message',
      occurredAt: '2026-12-13T14:00:10.000Z',
      title: 'Later message',
    });
    const earlierTimeHigherSeq = makeEvent(10, {
      eventId: 'tool:late-flush',
      sdkType: 'tool.shell_output',
      level: 'trace',
      status: 'running',
      occurredAt: '2026-12-13T14:00:08.000Z',
      title: 'Earlier shell output',
    });
    expect(
      buildActivityTimeline([laterTimeLowerSeq, earlierTimeHigherSeq]).map((n) => n.eventId),
    ).toEqual(['tool:late-flush', 'sdk:later-msg']);
    expect(
      sortActivityEventsChronologically([laterTimeLowerSeq, earlierTimeHigherSeq]).map((e) => e.seq),
    ).toEqual([10, 9]);
  });

  it('sorts single-element arrays without copy mutation, preserves firstSeq on out-of-order group arrivals, and sorts multiple children', () => {
    const single = [makeEvent(1)];
    expect(sortActivityEventsChronologically(single)).toEqual(single);

    // Parent with 2 children arriving in reverse order + same eventId with a lower seq arriving after a higher seq
    const parent = makeEvent(1, {
      eventId: 'subagent:multi',
      sdkType: 'subagent.started',
      category: 'subagent',
      status: 'running',
      title: 'Multi parent',
    });
    const childB = makeEvent(5, {
      eventId: 'tool:c-b',
      parentEventId: 'subagent:multi',
      sdkType: 'tool.execution_start',
      category: 'tool',
      status: 'running',
      occurredAt: '2026-12-13T14:00:05.000Z',
      title: 'Child B',
    });
    const childA = makeEvent(2, {
      eventId: 'tool:c-a',
      parentEventId: 'subagent:multi',
      sdkType: 'tool.execution_start',
      category: 'tool',
      status: 'running',
      occurredAt: '2026-12-13T14:00:02.000Z',
      title: 'Child A',
    });
    // Progress event followed by a non-progress event with empty title falls back cleanly; earlier seq with later timestamp tests firstSeq update
    const groupedEarlierTime = makeEvent(9, {
      eventId: 'tool:mix',
      sdkType: 'tool.execution_progress',
      category: 'tool',
      status: 'running',
      occurredAt: '2026-12-13T14:00:03.000Z',
      title: 'Progress chunk',
    });
    const groupedLaterTimeLowerSeq = makeEvent(4, {
      eventId: 'tool:mix',
      sdkType: 'tool.execution_complete',
      category: 'tool',
      status: 'succeeded',
      occurredAt: '2026-12-13T14:00:06.000Z',
      title: 'Finished mix',
    });

    const tree = buildActivityTimeline([parent, childB, childA, groupedEarlierTime, groupedLaterTimeLowerSeq]);
    const p = tree.find((n) => n.eventId === 'subagent:multi')!;
    expect(p.children.map((c) => c.eventId)).toEqual(['tool:c-a', 'tool:c-b']);
    const mixed = tree.find((n) => n.eventId === 'tool:mix')!;
    expect(mixed.firstSeq).toBe(4);
    expect(mixed.title).toBe('Finished mix');
  });
});
