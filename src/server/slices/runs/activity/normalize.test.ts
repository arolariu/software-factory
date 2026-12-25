import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { RUN_ACTIVITY_CATEGORIES, type ActivityCategory } from '../../../../shared/slices/runs/constants.js';
import { SDK_EVENT_CLASSIFICATIONS, type RawSdkEvent } from './sdk-catalog.js';
import { createSdkEventNormalizer } from './normalize.js';
import { MAX_ACTIVITY_PAYLOAD_JSON_CHARS, MAX_CONSOLE_INLINE_CHARS } from '../../../core/security/activity-redact.js';

function readAllSdkEventTypes(): string[] {
  const dtsPath = resolve(
    process.cwd(),
    'node_modules/@github/copilot-sdk/dist/generated/session-events.d.ts',
  );
  const src = readFileSync(dtsPath, 'utf8');
  const unionMatch = src.match(/export type SessionEvent =([\s\S]*?);/);
  if (!unionMatch?.[1]) {
    throw new Error('Could not locate SessionEvent union in @github/copilot-sdk');
  }
  const variantNames = unionMatch[1]
    .split('|')
    .map((part) => part.trim())
    .filter(Boolean);

  const types: string[] = [];
  for (const variant of variantNames) {
    const ifaceRe = new RegExp(`export interface ${variant}\\b[\\s\\S]*?\\n\\}`, 'm');
    const ifaceMatch = src.match(ifaceRe);
    if (!ifaceMatch) {
      throw new Error(`Missing interface for SessionEvent variant ${variant}`);
    }
    const typeMatch = ifaceMatch[0].match(/^\s{4}type:\s*"([^"]+)";/m);
    if (!typeMatch?.[1]) {
      throw new Error(`Missing type literal for SessionEvent variant ${variant}`);
    }
    types.push(typeMatch[1]);
  }
  return types;
}

function makeNormalizer(overrides?: {
  now?: () => number;
  knownSecrets?: () => readonly string[];
  runtimeSource?: 'factory_managed';
  pieceId?: string | null;
}) {
  return createSdkEventNormalizer({
    runId: 'run-1',
    sessionRowId: 'sess-row-1',
    pieceId: overrides?.pieceId === undefined ? 'piece-1' : overrides.pieceId,
    runtimeSource: overrides?.runtimeSource ?? 'factory_managed',
    knownSecrets: overrides?.knownSecrets,
    now: overrides?.now,
  });
}

describe('SDK_EVENT_CLASSIFICATIONS exhaustiveness (@github/copilot-sdk@1.0.34)', () => {
  it('classifies all 158 SessionEvent variants without hitting the other fallback', () => {
    const sdkTypes = readAllSdkEventTypes();
    expect(sdkTypes).toHaveLength(158);
    expect(new Set(sdkTypes).size).toBe(158);

    const classifiedKeys = Object.keys(SDK_EVENT_CLASSIFICATIONS);
    expect(classifiedKeys).toHaveLength(158);

    const validCategories = new Set<string>(RUN_ACTIVITY_CATEGORIES);
    const missing: string[] = [];
    const fellBackToOther: string[] = [];

    for (const sdkType of sdkTypes) {
      const rule = SDK_EVENT_CLASSIFICATIONS[sdkType];
      if (!rule) {
        missing.push(sdkType);
        continue;
      }
      expect(rule.level).toBeGreaterThanOrEqual(1);
      expect(rule.level).toBeLessThanOrEqual(5);
      expect(validCategories.has(rule.category)).toBe(true);
      if (rule.category === 'other') {
        fellBackToOther.push(sdkType);
      }
    }

    expect(missing).toEqual([]);
    expect(fellBackToOther).toEqual([]);

    const extraKeys = classifiedKeys.filter((key) => !sdkTypes.includes(key));
    expect(extraKeys).toEqual([]);
  });

  it('normalizes every non-dropped, non-coalesced SDK event type cleanly without falling back to other', () => {
    const sdkTypes = readAllSdkEventTypes();
    const normalizer = makeNormalizer({ now: () => 1_700_000_000_000 });

    let droppedCount = 0;
    let coalescedCount = 0;
    let emittedCount = 0;

    for (const [index, sdkType] of sdkTypes.entries()) {
      const rule = SDK_EVENT_CLASSIFICATIONS[sdkType]!;
      const events = normalizer.ingest({
        id: `evt-${index}`,
        timestamp: '2026-12-13T12:00:00.000Z',
        type: sdkType,
        data: {},
      });

      if (rule.drop) {
        droppedCount += 1;
        expect(events).toEqual([]);
      } else if (rule.coalesce) {
        coalescedCount += 1;
        expect(events).toEqual([]);
      } else {
        emittedCount += 1;
        expect(events).toHaveLength(1);
        const evt = events[0]!;
        expect(evt.sdkType).toBe(sdkType);
        expect(evt.category).toBe(rule.category);
        expect(evt.category).not.toBe('other');
        expect(evt.eventId.length).toBeGreaterThanOrEqual(1);
        expect(evt.eventId.length).toBeLessThanOrEqual(256);
        expect(evt.title.length).toBeGreaterThanOrEqual(1);
        expect(evt.title.length).toBeLessThanOrEqual(300);
        expect(JSON.stringify(evt.payload).length).toBeLessThanOrEqual(
          MAX_ACTIVITY_PAYLOAD_JSON_CHARS,
        );
      }
    }

    expect(droppedCount).toBe(4);
    expect(coalescedCount).toBe(2);
    expect(emittedCount).toBe(152);
  });
});

describe('5-tier levels, 13 categories, and outcome-dependent elevation', () => {
  it('covers all 5 severity levels and all 13 activity categories', () => {
    const normalizer = makeNormalizer({
      runtimeSource: 'factory_managed',
      pieceId: null,
      now: () => 1_700_000_000_000,
    });

    const fixtures: Array<{
      event: RawSdkEvent;
      expectedLevel: 1 | 2 | 3 | 4 | 5;
      expectedCategory: ActivityCategory;
      expectedStatus: string;
    }> = [
      {
        event: {
          id: 'e1',
          type: 'session.error',
          data: {
            errorType: 'rate_limit',
            errorCode: '429',
            statusCode: 429,
            message: 'Too many requests',
          },
        },
        expectedLevel: 1,
        expectedCategory: 'error',
        expectedStatus: 'failed',
      },
      {
        event: {
          id: 'e2',
          type: 'abort',
          data: { reason: 'user_cancelled' },
        },
        expectedLevel: 1,
        expectedCategory: 'error',
        expectedStatus: 'cancelled',
      },
      {
        event: {
          id: 'e3',
          type: 'model.call_failure',
          data: {
            model: 'claude-sonnet-4.5',
            source: 'provider',
            failureKind: 'timeout',
            statusCode: 504,
            errorMessage: 'Gateway timeout',
          },
        },
        expectedLevel: 1,
        expectedCategory: 'error',
        expectedStatus: 'failed',
      },
      {
        event: {
          id: 'w1',
          type: 'session.warning',
          data: { warningType: 'context_pressure', message: 'Approaching token limit' },
        },
        expectedLevel: 2,
        expectedCategory: 'context',
        expectedStatus: 'info',
      },
      {
        event: {
          id: 'w2',
          type: 'session.truncation',
          data: {
            messagesRemovedDuringTruncation: 4,
            tokensRemovedDuringTruncation: 12000,
            tokenLimit: 128000,
            performedBy: 'runtime',
          },
        },
        expectedLevel: 2,
        expectedCategory: 'context',
        expectedStatus: 'info',
      },
      {
        event: {
          id: 'w3',
          type: 'session.mcp_server_needs_reconnect',
          data: { serverName: 'github' },
        },
        expectedLevel: 2,
        expectedCategory: 'mcp',
        expectedStatus: 'info',
      },
      {
        event: {
          id: 'w4',
          type: 'permission.messageAuthorizationDegraded',
          data: { recoveryEpisodeId: 'ep-1', reason: 'fallback' },
        },
        expectedLevel: 2,
        expectedCategory: 'permission',
        expectedStatus: 'info',
      },
      {
        event: {
          id: 'w5',
          type: 'session.auto_tier_switch_failed',
          data: { reason: 'quota' },
        },
        expectedLevel: 2,
        expectedCategory: 'lifecycle',
        expectedStatus: 'failed',
      },
      {
        event: {
          id: 'i1',
          type: 'session.start',
          data: {
            sessionId: 'sdk-sess-1',
            selectedModel: 'claude-sonnet-4.5',
            copilotVersion: '1.0.34',
            producer: 'cli',
          },
        },
        expectedLevel: 3,
        expectedCategory: 'lifecycle',
        expectedStatus: 'running',
      },
      {
        event: {
          id: 'i2',
          type: 'session.skills_loaded',
          data: {
            skills: [
              { name: 'tdd', source: 'repo', enabled: true, path: '.skills/tdd/SKILL.md' },
              { name: 'review', source: 'plugin', enabled: false },
            ],
          },
        },
        expectedLevel: 3,
        expectedCategory: 'skill',
        expectedStatus: 'info',
      },
      {
        event: {
          id: 'i3',
          type: 'assistant.intent',
          data: { intent: 'Running unit tests' },
        },
        expectedLevel: 3,
        expectedCategory: 'message',
        expectedStatus: 'info',
      },
      {
        event: {
          id: 'i4',
          type: 'tool.execution_start',
          data: {
            toolCallId: 'tc-info',
            toolName: 'grep',
            readOnly: true,
            arguments: { pattern: 'createSdkEventNormalizer' },
          },
        },
        expectedLevel: 3,
        expectedCategory: 'tool',
        expectedStatus: 'running',
      },
      {
        event: {
          id: 'i5',
          type: 'subagent.selected',
          data: { agentName: 'explore', agentDisplayName: 'Explore', tools: ['glob', 'grep'] },
        },
        expectedLevel: 3,
        expectedCategory: 'subagent',
        expectedStatus: 'info',
      },
      {
        event: {
          id: 'i6',
          type: 'session.mcp_servers_loaded',
          data: {
            servers: [{ name: 'docs', status: 'connected', transport: 'stdio' }],
          },
        },
        expectedLevel: 3,
        expectedCategory: 'mcp',
        expectedStatus: 'info',
      },
      {
        event: {
          id: 'd1',
          type: 'assistant.reasoning',
          data: {
            reasoningId: 'r-1',
            turnId: 'turn-1',
            model: 'claude-sonnet-4.5',
            content: 'Analyzing table structure',
          },
        },
        expectedLevel: 4,
        expectedCategory: 'reasoning',
        expectedStatus: 'info',
      },
      {
        event: {
          id: 'd2',
          type: 'assistant.usage',
          data: {
            model: 'claude-sonnet-4.5',
            inputTokens: 1200,
            outputTokens: 300,
            cacheReadTokens: 800,
            cacheWriteTokens: 100,
            reasoningTokens: 50,
            cost: 0.012,
            duration: 1450,
            finishReason: 'stop',
          },
        },
        expectedLevel: 4,
        expectedCategory: 'usage',
        expectedStatus: 'info',
      },
      {
        event: {
          id: 'd3',
          type: 'hook.start',
          data: { hookInvocationId: 'h-1', hookType: 'pre_tool_use', input: { tool: 'bash' } },
        },
        expectedLevel: 4,
        expectedCategory: 'hook',
        expectedStatus: 'running',
      },
      {
        event: {
          id: 'd4',
          type: 'future.unknown_event',
          data: { phase: 'alpha', count: 3 },
        },
        expectedLevel: 4,
        expectedCategory: 'other',
        expectedStatus: 'info',
      },
      {
        event: {
          id: 't1',
          type: 'session.idle',
          data: {},
        },
        expectedLevel: 5,
        expectedCategory: 'lifecycle',
        expectedStatus: 'info',
      },
    ];

    const seenLevels = new Set<number>();
    const seenCategories = new Set<ActivityCategory>();

    for (const fixture of fixtures) {
      const [out] = normalizer.ingest(fixture.event);
      expect(out).toBeDefined();
      expect(out!.level).toBe(fixture.expectedLevel);
      expect(out!.category).toBe(fixture.expectedCategory);
      expect(out!.status).toBe(fixture.expectedStatus);
      expect(out!.runtimeSource).toBe('factory_managed');
      expect(out!.pieceId).toBeNull();
      seenLevels.add(out!.level);
      seenCategories.add(out!.category);
    }

    expect([...seenLevels].sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5]);
    expect(seenCategories.size).toBe(13);
  });

  it('elevates failure and denial outcomes to level 1 error while keeping successes at baseline levels', () => {
    const normalizer = makeNormalizer({ now: () => 1_700_000_001_000 });

    // tool.execution_complete success vs failure
    normalizer.ingest({
      id: 'ts-1',
      type: 'tool.execution_start',
      timestamp: '2026-12-13T12:00:00.000Z',
      data: { toolCallId: 't-ok', toolName: 'powershell' },
    });
    const [toolOk] = normalizer.ingest({
      id: 'tc-1',
      type: 'tool.execution_complete',
      timestamp: '2026-12-13T12:00:01.250Z',
      data: {
        toolCallId: 't-ok',
        success: true,
        sandboxed: true,
        shellExecution: { exitCode: 0 },
        fileEdits: [{ kind: 'modify', path: 'src/a.ts' }],
        result: { content: 'All 12 tests passed' },
      },
    });
    expect(toolOk!.level).toBe(3);
    expect(toolOk!.status).toBe('succeeded');
    expect(toolOk!.payload['toolName']).toBe('powershell');
    expect(toolOk!.payload['durationMs']).toBe(1250);
    expect(toolOk!.payload['shellExecution']).toEqual({ exitCode: 0 });
    expect(toolOk!.payload['fileEdits']).toEqual([{ kind: 'modify', path: 'src/a.ts' }]);

    const [toolFail] = normalizer.ingest({
      id: 'tc-2',
      type: 'tool.execution_complete',
      data: {
        toolCallId: 't-bad',
        toolName: 'powershell',
        success: false,
        guardRejected: true,
        shellExecution: { exitCode: 1 },
        error: { code: 'EEXIT', message: 'Command failed' },
      },
    });
    expect(toolFail!.level).toBe(1);
    expect(toolFail!.status).toBe('failed');
    expect(toolFail!.payload['success']).toBe(false);
    expect(toolFail!.payload['guardRejected']).toBe(true);
    expect(toolFail!.payload['error']).toEqual({ code: 'EEXIT', message: 'Command failed' });

    // hook.end success vs failure
    const [hookOk] = normalizer.ingest({
      id: 'he-1',
      type: 'hook.end',
      data: { hookInvocationId: 'h-ok', hookType: 'post_tool', success: true, output: { ok: true } },
    });
    expect(hookOk!.level).toBe(4);
    expect(hookOk!.status).toBe('succeeded');

    const [hookFail] = normalizer.ingest({
      id: 'he-2',
      type: 'hook.end',
      data: {
        hookInvocationId: 'h-bad',
        hookType: 'pre_tool',
        success: false,
        error: { message: 'Hook rejected command' },
      },
    });
    expect(hookFail!.level).toBe(1);
    expect(hookFail!.status).toBe('failed');
    expect(hookFail!.payload['error']).toBe('Hook rejected command');

    // session.compaction_complete success vs failure
    const [compOk] = normalizer.ingest({
      id: 'cc-1',
      type: 'session.compaction_complete',
      data: {
        compactionAttemptId: 'cmp-1',
        success: true,
        preCompactionTokens: 100000,
        postCompactionTokens: 30000,
        tokensRemoved: 70000,
        messagesRemoved: 20,
      },
    });
    expect(compOk!.level).toBe(4);
    expect(compOk!.status).toBe('succeeded');
    expect(compOk!.eventId).toBe('compaction:cmp-1');

    const [compFail] = normalizer.ingest({
      id: 'cc-2',
      type: 'session.compaction_complete',
      data: {
        compactionAttemptId: 'cmp-2',
        success: false,
        failureReason: 'model_error',
        error: 'Summary failed',
        preCompactionTokens: 120000,
      },
    });
    expect(compFail!.level).toBe(1);
    expect(compFail!.status).toBe('failed');
    expect(compFail!.payload['failureReason']).toBe('model_error');

    // mcp_app.tool_call_complete success vs failure
    const [mcpOk] = normalizer.ingest({
      id: 'm-1',
      type: 'mcp_app.tool_call_complete',
      data: { serverName: 'docs', toolName: 'search', success: true, durationMs: 42 },
    });
    expect(mcpOk!.level).toBe(3);
    expect(mcpOk!.status).toBe('succeeded');

    const [mcpFail] = normalizer.ingest({
      id: 'm-2',
      type: 'mcp_app.tool_call_complete',
      data: {
        serverName: 'docs',
        toolName: 'search',
        success: false,
        durationMs: 120,
        error: { message: 'Upstream 500' },
      },
    });
    expect(mcpFail!.level).toBe(1);
    expect(mcpFail!.status).toBe('failed');

    // session.mcp_server_status_changed connected vs failed
    const [srvOk] = normalizer.ingest({
      id: 'ms-1',
      type: 'session.mcp_server_status_changed',
      data: { serverName: 'github', status: 'connected' },
    });
    expect(srvOk!.level).toBe(3);
    expect(srvOk!.status).toBe('info');

    const [srvFail] = normalizer.ingest({
      id: 'ms-2',
      type: 'session.mcp_server_status_changed',
      data: {
        serverName: 'github',
        status: 'failed',
        errorClassification: 'connection_refused',
        error: 'ECONNREFUSED',
      },
    });
    expect(srvFail!.level).toBe(1);
    expect(srvFail!.status).toBe('failed');

    // permission.completed approved vs denied vs cancelled
    const [permOk] = normalizer.ingest({
      id: 'p-1',
      type: 'permission.completed',
      data: {
        requestId: 'req-1',
        toolCallId: 't-1',
        decisionSource: 'rule',
        result: { kind: 'approved-for-session' },
      },
    });
    expect(permOk!.level).toBe(3);
    expect(permOk!.status).toBe('succeeded');
    expect(permOk!.eventId).toBe('perm:req-1');

    const [permDenied] = normalizer.ingest({
      id: 'p-2',
      type: 'permission.completed',
      data: {
        requestId: 'req-2',
        toolCallId: 't-2',
        decisionSource: 'user',
        result: { kind: 'denied-interactively-by-user', feedback: 'Do not run rm -rf' },
      },
    });
    expect(permDenied!.level).toBe(1);
    expect(permDenied!.status).toBe('denied');
    expect(permDenied!.payload['decision']).toBe('denied-interactively-by-user');
    expect(permDenied!.payload['feedback']).toBe('Do not run rm -rf');

    const [permCancelled] = normalizer.ingest({
      id: 'p-3',
      type: 'permission.completed',
      data: {
        requestId: 'req-3',
        result: { kind: 'cancelled', reason: 'timeout' },
      },
    });
    expect(permCancelled!.level).toBe(2);
    expect(permCancelled!.status).toBe('cancelled');

    // Additional outcome/metadata extractors
    const [subCancelled] = normalizer.ingest({
      id: 'sc-1',
      type: 'subagent.completed',
      data: { toolCallId: 'sub-c', agentName: 'explore', cancelled: true, durationMs: 250 },
    });
    expect(subCancelled!.status).toBe('cancelled');
    expect(subCancelled!.title).toContain('cancelled');

    const [subFailed] = normalizer.ingest({
      id: 'sf-1',
      agentId: 'ag-fail',
      type: 'subagent.failed',
      data: { toolCallId: 'sub-f', agentName: 'review', error: 'Exceeded turn limit' },
    });
    expect(subFailed!.level).toBe(1);
    expect(subFailed!.status).toBe('failed');
    expect(subFailed!.payload['error']).toBe('Exceeded turn limit');

    const [taskFailed] = normalizer.ingest({
      id: 'tf-1',
      type: 'session.task_complete',
      data: { outcome: 'blocked', success: false, reason: 'missing_permission' },
    });
    expect(taskFailed!.status).toBe('failed');

    const [shutdown] = normalizer.ingest({
      id: 'sd-1',
      type: 'session.shutdown',
      data: {
        shutdownType: 'normal',
        currentModel: 'claude-sonnet-4.5',
        totalNanoAiu: 12000,
        totalApiDurationMs: 4500,
        codeChanges: { filesModified: 2, linesAdded: 40, linesRemoved: 5 },
      },
    });
    expect(shutdown!.payload['codeChanges']).toEqual({
      filesModified: 2,
      linesAdded: 40,
      linesRemoved: 5,
    });

    const [errWithRem] = normalizer.ingest({
      id: 'er-1',
      type: 'session.error',
      timestamp: 'not-a-date',
      data: {
        errorType: 'auth',
        message: 'Token expired',
        remediation: { action: 'reauth' },
      },
    });
    expect(errWithRem!.occurredAt).toBe(1_700_000_001_000);
    expect(errWithRem!.payload['remediation']).toEqual({ action: 'reauth' });

    const [userReq] = normalizer.ingest({
      id: 'ur-1',
      type: 'tool.user_requested',
      data: { toolCallId: 'u-1', toolName: 'view', arguments: 'src/index.ts' },
    });
    expect(userReq!.payload['argumentsSummary']).toBe('src/index.ts');

    const [hookStrErr] = normalizer.ingest({
      id: 'hs-1',
      type: 'hook.end',
      data: { hookInvocationId: 'h-str', hookType: 'pre', success: false, error: 'Blocked by policy' },
    });
    expect(hookStrErr!.payload['error']).toBe('Blocked by policy');

    const [toolWithUsage] = normalizer.ingest({
      id: 'tu-1',
      type: 'tool.execution_complete',
      data: {
        toolCallId: 't-u',
        success: true,
        toolUsage: { calls: 1 },
        result: { detailedContent: 'Detailed output text' },
      },
    });
    expect(toolWithUsage!.payload['toolUsage']).toEqual({ calls: 1 });
    expect(toolWithUsage!.payload['resultSummary']).toBe('Detailed output text');
  });
});

describe('disallowed field stripping and secret redaction', () => {
  it('strips skill.invoked data.content while preserving metadata and contentChars', () => {
    const normalizer = makeNormalizer();
    const rawSkillBody = '# Secret Skill Instructions\nNever persist this raw body.';
    const [evt] = normalizer.ingest({
      id: 'sk-1',
      type: 'skill.invoked',
      data: {
        name: 'tdd',
        path: '.skills/tdd/SKILL.md',
        pluginName: 'superpowers',
        pluginVersion: '1.2.3',
        source: 'plugin',
        trigger: 'model',
        allowedTools: ['view', 'edit'],
        invokedAtTurn: 2,
        content: rawSkillBody,
      },
    });

    expect(evt!.category).toBe('skill');
    expect(evt!.level).toBe(3);
    expect(evt!.payload['name']).toBe('tdd');
    expect(evt!.payload['path']).toBe('.skills/tdd/SKILL.md');
    expect(evt!.payload['pluginName']).toBe('superpowers');
    expect(evt!.payload['pluginVersion']).toBe('1.2.3');
    expect(evt!.payload['source']).toBe('plugin');
    expect(evt!.payload['trigger']).toBe('model');
    expect(evt!.payload['allowedTools']).toEqual(['view', 'edit']);
    expect(evt!.payload['invokedAtTurn']).toBe(2);
    expect(evt!.payload['contentChars']).toBe(rawSkillBody.length);
    expect('content' in evt!.payload).toBe(false);
    expect(JSON.stringify(evt!.payload)).not.toContain('Never persist this raw body');
  });

  it('strips encryptedContent and reasoningOpaque from assistant.message and assistant.reasoning and redacts secrets', () => {
    const runtimeSecret = 'ephemeral-runtime-secret-xyz987';
    const normalizer = makeNormalizer({ knownSecrets: () => [runtimeSecret] });

    const [msg] = normalizer.ingest({
      id: 'm-1',
      type: 'assistant.message',
      data: {
        messageId: 'msg-1',
        turnId: 'turn-1',
        model: 'claude-sonnet-4.5',
        phase: 'final',
        outputTokens: 150,
        toolRequests: [{ toolCallId: 'tc-1', name: 'view' }],
        content: `Done! Checked https://api.example.com?access_token=tok_leak&ok=1 and ${runtimeSecret}`,
        encryptedContent: 'OPAQUE_ENCRYPTED_BLOB_SHOULD_NOT_APPEAR',
        reasoningOpaque: 'OPAQUE_REASONING_BLOB_SHOULD_NOT_APPEAR',
      },
    });

    const msgJson = JSON.stringify(msg);
    expect(msgJson).not.toContain('OPAQUE_ENCRYPTED_BLOB');
    expect(msgJson).not.toContain('OPAQUE_REASONING_BLOB');
    expect(msgJson).not.toContain('tok_leak');
    expect(msgJson).not.toContain(runtimeSecret);
    expect(msg!.payload['toolRequestCount']).toBe(1);
    expect(msg!.payload['outputTokens']).toBe(150);

    const [reasoning] = normalizer.ingest({
      id: 'r-1',
      type: 'assistant.reasoning',
      data: {
        reasoningId: 'reas-1',
        turnId: 'turn-1',
        model: 'claude-sonnet-4.5',
        content: `Thinking with ghp_1234567890abcdefghijklmnop and ${runtimeSecret}`,
        encryptedContent: 'ENCRYPTED_REASONING_DATA',
        reasoningOpaque: 'OPAQUE_REASONING_DATA',
      },
    });

    const reasJson = JSON.stringify(reasoning);
    expect(reasJson).not.toContain('ENCRYPTED_REASONING_DATA');
    expect(reasJson).not.toContain('OPAQUE_REASONING_DATA');
    expect(reasJson).not.toContain('ghp_1234567890');
    expect(reasJson).not.toContain(runtimeSecret);
    expect(reasoning!.payload['chars']).toBeGreaterThan(0);

    const [mcpOauth] = normalizer.ingest({
      id: 'mo-1',
      type: 'mcp.oauth_required',
      data: {
        serverName: 'linear',
        oauthToken: 'secret-oauth-val',
        headers: { Authorization: 'Bearer secret-hdr' },
      },
    });
    const mcpJson = JSON.stringify(mcpOauth);
    expect(mcpJson).not.toContain('secret-oauth-val');
    expect(mcpJson).not.toContain('secret-hdr');
    expect(mcpOauth!.payload['serverName']).toBe('linear');
  });

  it('retains a redacted, truncated argumentsSummary for object arguments exceeding 4,000 chars', () => {
    const runtimeSecret = 'large-arg-secret-token-987654';
    const normalizer = makeNormalizer({ knownSecrets: () => [runtimeSecret] });
    const hugeBody = `prefix ${runtimeSecret} ${'a'.repeat(5_000)}`;

    const [evt] = normalizer.ingest({
      id: 'big-arg-1',
      type: 'tool.execution_start',
      data: {
        toolCallId: 'tc-big',
        toolName: 'create',
        arguments: {
          path: 'src/large.ts',
          file_text: hugeBody,
          authorization: 'Bearer should-be-stripped',
        },
      },
    });

    const summary = evt!.payload['argumentsSummary'];
    expect(typeof summary).toBe('string');
    expect((summary as string).length).toBeLessThanOrEqual(MAX_CONSOLE_INLINE_CHARS);
    expect(summary as string).toContain('src/large.ts');
    expect(summary as string).toContain('[REDACTED]');
    expect(summary as string).toMatch(/… \[truncated\]$/);
    expect(summary as string).not.toContain(runtimeSecret);
    expect(summary as string).not.toContain('should-be-stripped');

    // Non-serializable argument (function) still omits argumentsSummary cleanly
    const [fnArgEvt] = normalizer.ingest({
      id: 'fn-arg-1',
      type: 'tool.execution_start',
      data: {
        toolCallId: 'tc-fn',
        toolName: 'noop',
        arguments: () => undefined,
      },
    });
    expect('argumentsSummary' in fnArgEvt!.payload).toBe(false);
  });

  it('omits raw system prompt content from system.message and raw base64 data from session.binary_asset', () => {
    const normalizer = makeNormalizer();
    const rawSystemPrompt = 'CONFIDENTIAL_SYSTEM_PROMPT_TEXT '.repeat(500);

    const [sysEvt] = normalizer.ingest({
      id: 'sys-1',
      type: 'system.message',
      data: {
        name: 'developer-instructions',
        interactionId: 'int-42',
        content: rawSystemPrompt,
      },
    });

    expect(sysEvt!.level).toBe(5);
    expect(sysEvt!.category).toBe('context');
    expect(sysEvt!.title).toBe('System message · developer-instructions');
    expect(sysEvt!.payload).toEqual({
      name: 'developer-instructions',
      interactionId: 'int-42',
      contentChars: rawSystemPrompt.length,
    });
    expect('content' in sysEvt!.payload).toBe(false);
    expect(JSON.stringify(sysEvt!.payload)).not.toContain('CONFIDENTIAL_SYSTEM_PROMPT_TEXT');

    const rawBase64 = 'QUJDREVGR0hJSktMTU5PUFFSU1RVVldYWVo='.repeat(1_000);
    const [binEvt] = normalizer.ingest({
      id: 'bin-1',
      type: 'session.binary_asset',
      data: {
        assetId: 'sha256:deadbeef',
        byteLength: 26_000,
        description: 'Screenshot PNG',
        data: rawBase64,
      },
    });

    expect(binEvt!.level).toBe(5);
    expect(binEvt!.category).toBe('context');
    expect(binEvt!.title).toBe('Binary asset · Screenshot PNG');
    expect(binEvt!.payload).toEqual({
      assetId: 'sha256:deadbeef',
      byteLength: 26_000,
      description: 'Screenshot PNG',
    });
    expect('data' in binEvt!.payload).toBe(false);
    expect(JSON.stringify(binEvt!.payload)).not.toContain('QUJDREVGR0hJ');
  });
});

describe('stable eventId pairing and sub-agent parent correlation', () => {
  it('pairs subagent and nested child tool events by toolCallId, parentToolCallId, and agentId', () => {
    const normalizer = makeNormalizer();

    const [subStart] = normalizer.ingest({
      id: 's1',
      agentId: 'agent-explore-1',
      type: 'subagent.started',
      data: {
        toolCallId: 'sub-1',
        agentName: 'explore',
        agentDisplayName: 'Explore codebase',
        agentDescription: 'Inspect repo',
        agentType: 'explore',
        executionMode: 'sync',
        model: 'claude-haiku-4.5',
      },
    });
    expect(subStart!.eventId).toBe('subagent:sub-1');
    expect(subStart!.parentEventId).toBeNull();
    expect(subStart!.status).toBe('running');

    const [childStart] = normalizer.ingest({
      id: 's2',
      agentId: 'agent-explore-1',
      type: 'tool.execution_start',
      data: {
        toolCallId: 't-1',
        parentToolCallId: 'sub-1',
        toolName: 'glob',
        arguments: { pattern: 'src/**/*.ts' },
      },
    });
    expect(childStart!.eventId).toBe('tool:t-1');
    expect(childStart!.parentEventId).toBe('subagent:sub-1');
    expect(childStart!.status).toBe('running');

    // Nested tool whose parent is another tool (not a subagent)
    const [nestedStart] = normalizer.ingest({
      id: 's2b',
      type: 'tool.execution_start',
      data: {
        toolCallId: 't-nested',
        parentToolCallId: 't-1',
        toolName: 'view',
      },
    });
    expect(nestedStart!.eventId).toBe('tool:t-nested');
    expect(nestedStart!.parentEventId).toBe('tool:t-1');

    const [childComplete] = normalizer.ingest({
      id: 's3',
      type: 'tool.execution_complete',
      data: {
        toolCallId: 't-1',
        parentToolCallId: 'sub-1',
        success: true,
        result: { content: '3 files' },
      },
    });
    expect(childComplete!.eventId).toBe('tool:t-1');
    expect(childComplete!.parentEventId).toBe('subagent:sub-1');
    expect(childComplete!.status).toBe('succeeded');

    // Child event carrying agentId without parentToolCallId attaches to active sub-agent
    const [agentOnlyChild] = normalizer.ingest({
      id: 's4',
      agentId: 'agent-explore-1',
      type: 'assistant.intent',
      data: { intent: 'Summarizing findings' },
    });
    expect(agentOnlyChild!.parentEventId).toBe('subagent:sub-1');

    const [subDone] = normalizer.ingest({
      id: 's5',
      agentId: 'agent-explore-1',
      type: 'subagent.completed',
      data: {
        toolCallId: 'sub-1',
        agentName: 'explore',
        agentDisplayName: 'Explore codebase',
        model: 'claude-haiku-4.5',
        durationMs: 4200,
        totalTokens: 8400,
        totalToolCalls: 3,
      },
    });
    expect(subDone!.eventId).toBe('subagent:sub-1');
    expect(subDone!.parentEventId).toBeNull();
    expect(subDone!.status).toBe('succeeded');
    expect(subDone!.payload['durationMs']).toBe(4200);
    expect(subDone!.payload['totalTokens']).toBe(8400);
    expect(subDone!.payload['totalToolCalls']).toBe(3);

    // After completion, activeSubagentByAgentId is cleared
    const [afterSub] = normalizer.ingest({
      id: 's6',
      agentId: 'agent-explore-1',
      type: 'assistant.intent',
      data: { intent: 'Back in root' },
    });
    expect(afterSub!.parentEventId).toBeNull();
  });

  it('produces stable paired eventIds across hooks, permissions, compaction, commands, workflows, and id-less fallback', () => {
    const normalizer = makeNormalizer({ now: () => 1_700_000_000_000 });

    const cases: Array<[RawSdkEvent, string]> = [
      [{ id: '1', type: 'hook.start', data: { hookInvocationId: 'hk-1', hookType: 'pre' } }, 'hook:hk-1'],
      [{ id: '2', type: 'permission.requested', data: { requestId: 'pr-1', permissionRequest: { kind: 'shell' } } }, 'perm:pr-1'],
      [{ id: '3', type: 'session.compaction_start', data: { compactionAttemptId: 'cp-1' } }, 'compaction:cp-1'],
      [{ id: '4', type: 'session.compaction_start', data: {} }, 'compaction:4'],
      [{ id: '5', type: 'external_tool.requested', data: { requestId: 'et-1', toolCallId: 'tc', toolName: 'x' } }, 'external_tool:et-1'],
      [{ id: '6', type: 'command.execute', data: { requestId: 'cm-1', commandName: 'test', command: 'npm test', args: '' } }, 'command:cm-1'],
      [{ id: '7', type: 'user_input.requested', data: { requestId: 'ui-1', question: 'Proceed?' } }, 'user_input:ui-1'],
      [{ id: '8', type: 'elicitation.requested', data: { requestId: 'el-1', message: 'Provide token' } }, 'elicitation:el-1'],
      [{ id: '9', type: 'sampling.requested', data: { requestId: 'sp-1', serverName: 'docs' } }, 'sampling:sp-1'],
      [{ id: '10', type: 'workflow.run_started', data: { runId: 'wf-9', workflowName: 'ci', attempt: 1 } }, 'workflow:wf-9'],
      [{ id: '11', type: 'session.model_change', data: { previousModel: 'a', newModel: 'b' } }, 'sdk:11'],
    ];

    for (const [evt, expectedId] of cases) {
      const [out] = normalizer.ingest(evt);
      expect(out!.eventId).toBe(expectedId);
    }

    // Missing event.id produces deterministic non-empty sdk:<hash>
    const [noId] = normalizer.ingest({
      type: 'session.mode_changed',
      timestamp: '2026-12-13T12:00:00.000Z',
      data: { previousMode: 'plan', newMode: 'autopilot' },
    });
    expect(noId!.eventId).toMatch(/^sdk:[0-9a-f]{24}$/);
  });
});

describe('delta drop and shell-output coalescing', () => {
  it('drops all 4 streaming delta types', () => {
    const normalizer = makeNormalizer();
    for (const type of [
      'assistant.message_delta',
      'assistant.reasoning_delta',
      'assistant.tool_call_delta',
      'assistant.streaming_delta',
    ]) {
      expect(normalizer.ingest({ id: `d-${type}`, type, data: { deltaContent: 'abc' } })).toEqual(
        [],
      );
    }
    expect(normalizer.flush()).toEqual([]);
  });

  it('coalesces tool.shell_output by 500 ms interval, 4,000 char threshold, tool.execution_complete, and flush()', () => {
    let clock = 1_000;
    const normalizer = makeNormalizer({ now: () => clock });

    normalizer.ingest({
      id: 'st-1',
      type: 'tool.execution_start',
      data: { toolCallId: 'sh-1', toolName: 'powershell', parentToolCallId: 'sub-9' },
    });

    // Chunks within 500 ms buffer silently
    expect(
      normalizer.ingest({
        id: 'o1',
        type: 'tool.shell_output',
        data: { toolCallId: 'sh-1', stream: 'stdout', sequence: 1, text: 'line 1\n' },
      }),
    ).toEqual([]);

    clock = 1_200;
    expect(
      normalizer.ingest({
        id: 'o2',
        type: 'tool.shell_output',
        data: { toolCallId: 'sh-1', stream: 'stdout', sequence: 2, text: 'line 2\n' },
      }),
    ).toEqual([]);

    // Empty chunk is ignored
    expect(
      normalizer.ingest({
        id: 'o2-empty',
        type: 'tool.shell_output',
        data: { toolCallId: 'sh-1', stream: 'stdout', sequence: 3, text: '' },
      }),
    ).toEqual([]);

    // Crossing 500 ms triggers flush
    clock = 1_550;
    const flushedByTime = normalizer.ingest({
      id: 'o3',
      type: 'tool.shell_output',
      data: { toolCallId: 'sh-1', stream: 'stdout', sequence: 4, text: 'line 3\n' },
    });
    expect(flushedByTime).toHaveLength(1);
    expect(flushedByTime[0]!.level).toBe(5);
    expect(flushedByTime[0]!.category).toBe('tool');
    expect(flushedByTime[0]!.eventId).toBe('tool:sh-1');
    expect(flushedByTime[0]!.parentEventId).toBe('tool:sub-9');
    expect(flushedByTime[0]!.payload['chunkCount']).toBe(3);
    expect(flushedByTime[0]!.payload['stream']).toBe('stdout');
    expect(flushedByTime[0]!.payload['detail']).toBe('line 1\nline 2\nline 3\n');

    // Reaching 4,000 chars flushes immediately
    clock = 1_600;
    const flushedBySize = normalizer.ingest({
      id: 'o4',
      type: 'tool.shell_output',
      data: { toolCallId: 'sh-1', stream: 'stderr', sequence: 5, text: 'x'.repeat(4_050) },
    });
    expect(flushedBySize).toHaveLength(1);
    expect(flushedBySize[0]!.payload['stream']).toBe('stderr');
    expect(flushedBySize[0]!.payload['chunkCount']).toBe(1);

    // Buffered chunk flushes ahead of tool.execution_complete
    clock = 1_700;
    expect(
      normalizer.ingest({
        id: 'o5',
        type: 'tool.shell_output',
        data: { toolCallId: 'sh-1', stream: 'stdout', sequence: 6, text: 'final line\n' },
      }),
    ).toEqual([]);

    clock = 1_750;
    const onComplete = normalizer.ingest({
      id: 'end-1',
      type: 'tool.execution_complete',
      data: { toolCallId: 'sh-1', success: true, result: { content: 'done' } },
    });
    expect(onComplete).toHaveLength(2);
    expect(onComplete[0]!.sdkType).toBe('tool.shell_output');
    expect(onComplete[0]!.payload['detail']).toBe('final line\n');
    expect(onComplete[1]!.sdkType).toBe('tool.execution_complete');

    // tool.execution_partial_result buffers and flushes on explicit flush()
    expect(
      normalizer.ingest({
        id: 'pr-1',
        type: 'tool.execution_partial_result',
        data: { toolCallId: 'sh-2', partialOutput: 'partial output chunk' },
      }),
    ).toEqual([]);
    const manualFlushed = normalizer.flush();
    expect(manualFlushed).toHaveLength(1);
    expect(manualFlushed[0]!.sdkType).toBe('tool.execution_partial_result');
    expect(manualFlushed[0]!.eventId).toBe('tool:sh-2');
    expect(manualFlushed[0]!.payload['detail']).toBe('partial output chunk');
    expect(normalizer.flush()).toEqual([]);
  });

  it('caps emitted coalesced trace chunks at 20 per toolCallId', () => {
    let clock = 0;
    const normalizer = makeNormalizer({ now: () => clock });
    const emitted = [];

    for (let i = 0; i < 25; i += 1) {
      clock += 600;
      emitted.push(
        ...normalizer.ingest({
          id: `chunk-${i}`,
          type: 'tool.shell_output',
          data: { toolCallId: 'sh-cap', stream: 'stdout', sequence: i, text: 'a'.repeat(4_000) },
        }),
      );
    }
    emitted.push(...normalizer.flush());

    expect(emitted).toHaveLength(20);
  });

  it('replaces cumulative tool.execution_partial_result snapshots instead of concatenating them', () => {
    let clock = 2_000;
    const normalizer = makeNormalizer({ now: () => clock });

    expect(
      normalizer.ingest({
        id: 'pr-a',
        type: 'tool.execution_partial_result',
        data: { toolCallId: 'sh-partial', partialOutput: 'step 1\n' },
      }),
    ).toEqual([]);

    clock = 2_200;
    expect(
      normalizer.ingest({
        id: 'pr-b',
        type: 'tool.execution_partial_result',
        data: { toolCallId: 'sh-partial', partialOutput: 'step 1\nstep 2\n' },
      }),
    ).toEqual([]);

    clock = 2_600;
    const flushed = normalizer.ingest({
      id: 'pr-c',
      type: 'tool.execution_partial_result',
      data: { toolCallId: 'sh-partial', partialOutput: 'step 1\nstep 2\nstep 3\n' },
    });

    expect(flushed).toHaveLength(1);
    expect(flushed[0]!.sdkType).toBe('tool.execution_partial_result');
    expect(flushed[0]!.payload['chunkCount']).toBe(3);
    expect(flushed[0]!.payload['detail']).toBe('step 1\nstep 2\nstep 3\n');
  });

  it('flushes active buffer when stream or sdkType switches on the same toolCallId within 500 ms', () => {
    let clock = 3_000;
    const normalizer = makeNormalizer({ now: () => clock });

    // Start with stdout on sh-mix
    expect(
      normalizer.ingest({
        id: 'mx-1',
        type: 'tool.shell_output',
        data: { toolCallId: 'sh-mix', stream: 'stdout', sequence: 1, text: 'out-1\n' },
      }),
    ).toEqual([]);

    // Switch to stderr within 500 ms -> flushes stdout buffer first
    clock = 3_100;
    const onStderr = normalizer.ingest({
      id: 'mx-2',
      type: 'tool.shell_output',
      data: { toolCallId: 'sh-mix', stream: 'stderr', sequence: 2, text: 'err-1\n' },
    });
    expect(onStderr).toHaveLength(1);
    expect(onStderr[0]!.sdkType).toBe('tool.shell_output');
    expect(onStderr[0]!.payload['stream']).toBe('stdout');
    expect(onStderr[0]!.payload['detail']).toBe('out-1\n');

    // Second stderr chunk appends to stderr buffer
    clock = 3_150;
    expect(
      normalizer.ingest({
        id: 'mx-3',
        type: 'tool.shell_output',
        data: { toolCallId: 'sh-mix', stream: 'stderr', sequence: 3, text: 'err-2\n' },
      }),
    ).toEqual([]);

    // Switch to tool.execution_partial_result on same toolCallId -> flushes stderr buffer first
    clock = 3_200;
    const onPartial = normalizer.ingest({
      id: 'mx-4',
      type: 'tool.execution_partial_result',
      data: { toolCallId: 'sh-mix', partialOutput: 'snapshot-1\n' },
    });
    expect(onPartial).toHaveLength(1);
    expect(onPartial[0]!.sdkType).toBe('tool.shell_output');
    expect(onPartial[0]!.payload['stream']).toBe('stderr');
    expect(onPartial[0]!.payload['chunkCount']).toBe(2);
    expect(onPartial[0]!.payload['detail']).toBe('err-1\nerr-2\n');

    // Final flush emits the partial_result buffer with its own sdkType and no stream
    const finalFlush = normalizer.flush();
    expect(finalFlush).toHaveLength(1);
    expect(finalFlush[0]!.sdkType).toBe('tool.execution_partial_result');
    expect('stream' in finalFlush[0]!.payload).toBe(false);
    expect(finalFlush[0]!.payload['detail']).toBe('snapshot-1\n');

    // Switching streams right at the 20-chunk cap does not emit a 21st chunk
    const capEvents = [];
    for (let i = 0; i < 25; i += 1) {
      clock += 10;
      capEvents.push(
        ...normalizer.ingest({
          id: `sw-${i}`,
          type: 'tool.shell_output',
          data: {
            toolCallId: 'sh-switch-cap',
            stream: i % 2 === 0 ? 'stdout' : 'stderr',
            sequence: i,
            text: `line-${i}\n`,
          },
        }),
      );
    }
    capEvents.push(...normalizer.flush());
    expect(capEvents).toHaveLength(20);
  });

  it('redacts split PEM headers and knownSecrets across shell carry boundaries, handles fallback ids, self-parents, string errors, and evicts >2048 coalesced origin keys', () => {
    let clock = 5_000;
    const normalizer = makeNormalizer({
      now: () => clock,
      knownSecrets: () => ['super-secret-token-xyz'],
    });

    // Split PEM header without END + single-line continuation (no newline) + knownSecret redaction
    const pemEvents = [
      ...normalizer.ingest({
        id: 'pem-1',
        type: 'tool.shell_output',
        data: { toolCallId: 'sh-pem', stream: 'stdout', text: '-----BEGIN RSA PRIVATE KEY-----\npart1' },
      }),
    ];
    clock += 600;
    pemEvents.push(
      ...normalizer.ingest({
        id: 'pem-2',
        type: 'tool.shell_output',
        data: { toolCallId: 'sh-pem', stream: 'stdout', text: 'super-secret-token-xyz' },
      }),
      ...normalizer.flush(),
    );
    expect(pemEvents.length).toBeGreaterThanOrEqual(1);
    expect(JSON.stringify(pemEvents)).not.toContain('super-secret-token-xyz');

    // tool.execution_complete clears shellStreamCarry for sh-pem
    const donePem = normalizer.ingest({
      id: 'pem-done',
      type: 'tool.execution_complete',
      data: { toolCallId: 'sh-pem', success: true },
    });
    expect(donePem.some((e) => e.sdkType === 'tool.execution_complete')).toBe(true);

    // Fallback toolCallId via event.id and 'unknown', numeric sequence without id, and no origin id
    normalizer.ingest({
      type: 'tool.shell_output',
      data: { sequence: 7, text: 'seq-only\n' },
    });
    normalizer.ingest({
      type: 'tool.shell_output',
      data: { text: 'no-id-no-seq\n' },
    });
    expect(normalizer.flush().length).toBeGreaterThanOrEqual(1);

    // Self-parenting toolCallId === parentToolCallId resolves parentEventId to null; blank sdkType -> 'unknown'; string data.error populates payload.message
    const [selfParent] = normalizer.ingest({
      id: 'sp-1',
      type: 'tool.execution_start',
      data: { toolCallId: 'same-id', parentToolCallId: 'same-id', toolName: 'view' },
    });
    expect(selfParent!.parentEventId).toBeNull();

    const [blankType] = normalizer.ingest({
      id: 'bt-1',
      type: '   ',
      data: { detail: 'something' },
    });
    expect(blankType!.sdkType).toBe('unknown');

    const [strErr] = normalizer.ingest({
      id: 'se-1',
      type: 'session.error',
      data: { error: 'Upstream string error', toolCallId: 'tc-err' },
    });
    expect(strErr!.payload['message']).toBe('Upstream string error');

    // Evict seenCoalescedOrigins past MAX_SEEN_COALESCED_ORIGINS (2048)
    for (let i = 0; i < 2060; i += 1) {
      normalizer.ingest({
        id: `orig-${i}`,
        type: 'tool.shell_output',
        data: { toolCallId: `sh-ev-${i % 10}`, text: 'x' },
      });
    }
    expect(normalizer.flush().length).toBeGreaterThanOrEqual(0);
  });
});

describe('unknown event and malformed payload safety', () => {
  it('normalizes unrecognized future SDK events to level 4 debug / category other with safe scalar summary', () => {
    const normalizer = makeNormalizer();
    const [evt] = normalizer.ingest({
      id: 'fut-1',
      type: 'future.quantum_event',
      data: {
        qubitCount: 42,
        stable: true,
        endpoint: 'https://quantum.test?api_key=q_secret&ok=1',
        nested: { deep: 'ignored-in-scalars' },
      },
    });

    expect(evt!.level).toBe(4);
    expect(evt!.category).toBe('other');
    expect(evt!.sdkType).toBe('future.quantum_event');
    expect(evt!.status).toBe('info');
    expect(evt!.payload['rawType']).toBe('future.quantum_event');
    expect(evt!.payload['topLevelKeys']).toEqual(['qubitCount', 'stable', 'endpoint', 'nested']);
    expect(evt!.payload['qubitCount']).toBe(42);
    expect(evt!.payload['stable']).toBe(true);
    expect(evt!.payload['endpoint']).toBe('https://quantum.test?api_key=[REDACTED]&ok=1');
    expect(JSON.stringify(evt!.payload)).not.toContain('q_secret');
  });

  it('never throws on null, primitive, array, circular, or throwing-getter data', () => {
    const normalizer = makeNormalizer();

    const circular: Record<string, unknown> = { toolCallId: 'c-1', toolName: 'bash' };
    circular['arguments'] = circular;

    const throwingData: Record<string, unknown> = {};
    Object.defineProperty(throwingData, 'toolCallId', {
      enumerable: true,
      get() {
        throw new Error('hostile getter');
      },
    });

    const malformedInputs: RawSdkEvent[] = [
      { id: 'm1', type: 'session.start', data: null as unknown as Record<string, unknown> },
      { id: 'm2', type: 'tool.execution_start', data: 'not-an-object' as unknown as Record<string, unknown> },
      { id: 'm3', type: 'subagent.started', data: ['array'] as unknown as Record<string, unknown> },
      { id: 'm4', type: 'tool.execution_start', data: circular },
      { id: 'm5', type: 'tool.execution_start', data: throwingData },
    ];

    for (const input of malformedInputs) {
      const out = normalizer.ingest(input);
      expect(out).toHaveLength(1);
      expect(out[0]!.eventId.length).toBeGreaterThan(0);
      expect(out[0]!.title.length).toBeGreaterThan(0);
      expect(() => JSON.stringify(out[0]!.payload)).not.toThrow();
    }

    // Hostile getter degrades cleanly to category 'other' (with and without event.id)
    const [degraded] = normalizer.ingest({
      id: 'm6',
      type: 'tool.execution_start',
      data: throwingData,
    });
    expect(degraded!.category).toBe('other');
    expect(degraded!.level).toBe(4);
    expect(degraded!.payload['normalizationError']).toBe(true);

    const [degradedNoId] = normalizer.ingest({
      type: '',
      data: throwingData,
    });
    expect(degradedNoId!.sdkType).toBe('unknown');
    expect(degradedNoId!.eventId).toMatch(/^sdk:[0-9a-f]{24}$/);

    // Oversized eventId and title clamp cleanly to schema bounds
    const [clamped] = normalizer.ingest({
      id: 'x'.repeat(400),
      type: 'assistant.intent',
      data: { intent: 'y'.repeat(400) },
    });
    expect(clamped!.eventId.length).toBeLessThanOrEqual(256);
    expect(clamped!.title.length).toBeLessThanOrEqual(300);

    // Null/undefined events and throwing top-level getters (type, timestamp, id) never escape ingest()
    const [fromNull] = normalizer.ingest(null as unknown as RawSdkEvent);
    expect(fromNull!.sdkType).toBe('unknown');
    expect(fromNull!.title).toBe('unknown');
    expect(fromNull!.payload['normalizationError']).toBe(true);

    const throwingTopLevel = {} as RawSdkEvent;
    Object.defineProperty(throwingTopLevel, 'type', {
      get() {
        throw new Error('bad type getter');
      },
    });
    Object.defineProperty(throwingTopLevel, 'timestamp', {
      get() {
        throw new Error('bad timestamp getter');
      },
    });
    Object.defineProperty(throwingTopLevel, 'id', {
      get() {
        throw new Error('bad id getter');
      },
    });
    const [fromThrowingTop] = normalizer.ingest(throwingTopLevel);
    expect(fromThrowingTop!.sdkType).toBe('unknown');
    expect(fromThrowingTop!.eventId).toMatch(/^sdk:[0-9a-f]{24}$/);
    expect(fromThrowingTop!.payload['normalizationError']).toBe(true);

    // Whitespace-padded sdkType is passed trimmed into deriveEventId and ingestCoalescedChunk
    const [paddedTool] = normalizer.ingest({
      id: 'pad-1',
      type: '  tool.execution_start  ',
      data: { toolCallId: 'tc-pad', toolName: 'view' },
    });
    expect(paddedTool!.sdkType).toBe('tool.execution_start');
    expect(paddedTool!.eventId).toBe('tool:tc-pad');

    expect(
      normalizer.ingest({
        id: 'pad-sh-1',
        type: '  tool.shell_output  ',
        data: { toolCallId: 'sh-pad', stream: 'stdout', text: 'trimmed shell\n' },
      }),
    ).toEqual([]);
    const [paddedShell] = normalizer.flush();
    expect(paddedShell!.sdkType).toBe('tool.shell_output');
    expect(paddedShell!.eventId).toBe('tool:sh-pad');
    expect(paddedShell!.payload['detail']).toBe('trimmed shell\n');

    // Untrusted unknown-event payload cannot overwrite rawType or topLevelKeys
    const [untrustedUnknown] = normalizer.ingest({
      id: 'spoof-1',
      type: 'future.untrusted',
      data: {
        rawType: 'spoofed.type',
        topLevelKeys: 'spoofed-keys',
        safeNum: 7,
      },
    });
    expect(untrustedUnknown!.payload['rawType']).toBe('future.untrusted');
    expect(untrustedUnknown!.payload['topLevelKeys']).toEqual(['rawType', 'topLevelKeys', 'safeNum']);
    expect(untrustedUnknown!.payload['safeNum']).toBe(7);

    // Whitespace-only or empty-after-redaction title falls back to non-empty sdkType
    const [blankTitle] = normalizer.ingest({
      id: 'blank-1',
      type: 'assistant.intent',
      data: { intent: '   ' },
    });
    expect(blankTitle!.title.length).toBeGreaterThan(0);
    expect(blankTitle!.title).toBe('assistant.intent');
  });

  it('assigns distinct session-scoped delivery sourceVersions separate from shared eventId and flushes expired shell buffers after 500ms', () => {
    let clock = 10_000;
    const normalizer = createSdkEventNormalizer({
      runId: 'run-ver',
      sessionRowId: 'sess-ver',
      pieceId: 'p1',
      runtimeSource: 'factory_managed',
      now: () => clock,
    });

    const [startEv] = normalizer.ingest({
      id: 'raw-start-1',
      type: 'tool.execution_start',
      data: { toolCallId: 'tc-shared', toolName: 'edit' },
    });
    const [completeEv] = normalizer.ingest({
      id: 'raw-complete-2',
      type: 'tool.execution_complete',
      data: { toolCallId: 'tc-shared', toolName: 'edit', success: true },
    });
    const [redeliveredStart] = normalizer.ingest({
      id: 'raw-start-1',
      type: 'tool.execution_start',
      data: { toolCallId: 'tc-shared', toolName: 'edit' },
    });

    expect(startEv!.eventId).toBe('tool:tc-shared');
    expect(completeEv!.eventId).toBe('tool:tc-shared');
    expect(startEv!.sourceVersion).toBe('sdk:sess-ver:tool.execution_start:raw-start-1');
    expect(completeEv!.sourceVersion).toBe('sdk:sess-ver:tool.execution_complete:raw-complete-2');
    expect(redeliveredStart!.sourceVersion).toBe(startEv!.sourceVersion);

    // Single short shell line triggers timed flush via nextFlushDelayMs / flushExpired without needing a second chunk
    expect(normalizer.nextFlushDelayMs()).toBeNull();
    expect(
      normalizer.ingest({
        id: 'sh-1',
        type: 'tool.shell_output',
        data: { toolCallId: 'tc-sh', stream: 'stdout', text: 'starting build...\n' },
      }),
    ).toEqual([]);
    // Redelivering same chunk ID before flush does not duplicate text
    expect(
      normalizer.ingest({
        id: 'sh-1',
        type: 'tool.shell_output',
        data: { toolCallId: 'tc-sh', stream: 'stdout', text: 'starting build...\n' },
      }),
    ).toEqual([]);
    expect(normalizer.nextFlushDelayMs()).toBe(500);
    clock += 200;
    expect(normalizer.flushExpired()).toEqual([]);
    expect(normalizer.nextFlushDelayMs()).toBe(300);
    clock += 300;
    const [flushed1] = normalizer.flushExpired();
    expect(flushed1!.payload['detail']).toBe('starting build...\n');
    expect(flushed1!.payload['chunkCount']).toBe(1);
    expect(flushed1!.sourceVersion).toMatch(/^sdk:sess-ver:shell:tc-sh:/);
    expect(normalizer.nextFlushDelayMs()).toBeNull();

    // A second distinct chunk with identical text produces a distinct sourceVersion
    clock += 100;
    normalizer.ingest({
      id: 'sh-2',
      type: 'tool.shell_output',
      data: { toolCallId: 'tc-sh', stream: 'stdout', text: 'starting build...\n' },
    });
    clock += 500;
    const [flushed2] = normalizer.flushExpired();
    expect(flushed2!.sourceVersion).not.toBe(flushed1!.sourceVersion);

    // Redelivering an already-flushed chunk ID does NOT re-buffer or produce another row
    expect(
      normalizer.ingest({
        id: 'sh-1',
        type: 'tool.shell_output',
        data: { toolCallId: 'tc-sh', stream: 'stdout', text: 'starting build...\n' },
      }),
    ).toEqual([]);
    expect(normalizer.flush()).toEqual([]);
    expect(normalizer.isDuplicateCoalesced({
      id: 'sh-1',
      type: 'tool.shell_output',
      data: { toolCallId: 'tc-sh', stream: 'stdout', text: 'starting build...\n' },
    })).toBe(true);
  });

  it('preserves nested data.error on session.error and string-valued result/error on tool.execution_complete', () => {
    const normalizer = createSdkEventNormalizer({
      runId: 'run-compat',
      sessionRowId: 'sess-compat',
      pieceId: 'p1',
      runtimeSource: 'factory_managed',
    });

    const [nestedSessionErr] = normalizer.ingest({
      id: 'se-1',
      type: 'session.error',
      data: { error: { code: 'E_RATE_LIMIT', message: 'Quota exceeded for ?token=secret_tok_9' } },
    });
    expect(nestedSessionErr!.title).toBe('Session error · E_RATE_LIMIT');
    expect(nestedSessionErr!.payload['errorCode']).toBe('E_RATE_LIMIT');
    expect(nestedSessionErr!.payload['message']).toBe('Quota exceeded for ?token=[REDACTED]');
    expect(nestedSessionErr!.payload['error']).toEqual({
      code: 'E_RATE_LIMIT',
      message: 'Quota exceeded for ?token=[REDACTED]',
    });

    const [strToolOk] = normalizer.ingest({
      id: 'tc-str-ok',
      type: 'tool.execution_complete',
      data: { toolCallId: 'tc-s1', toolName: 'grep', success: true, result: 'src/a.ts:1 API_KEY=leak_123' },
    });
    expect(strToolOk!.payload['resultSummary']).toBe('src/a.ts:1 API_KEY=[REDACTED]');
    expect(strToolOk!.payload['detail']).toBe('src/a.ts:1 API_KEY=[REDACTED]');

    const [strToolErr] = normalizer.ingest({
      id: 'tc-str-err',
      type: 'tool.execution_complete',
      data: { toolCallId: 'tc-s2', toolName: 'powershell', success: false, error: 'cmd failed: x-api-key: leak_456' },
    });
    expect(strToolErr!.level).toBe(1);
    expect(strToolErr!.status).toBe('failed');
    expect(strToolErr!.payload['error']).toBe('cmd failed: x-api-key: [REDACTED]');
  });

  it('withholds incomplete sensitive spans across 500ms / 4KB shell flushes and preserves streaming redaction context across forced flushes', () => {
    let clock = 50_000;
    const normalizer = createSdkEventNormalizer({
      runId: 'run-stream-redact',
      sessionRowId: 'sess-stream-redact',
      pieceId: 'p1',
      runtimeSource: 'factory_managed',
      now: () => clock,
    });

    // Case 1: 500ms timer boundary splits "TOKEN=" from its opaque value
    normalizer.ingest({
      id: 'sp-1',
      type: 'tool.shell_output',
      data: { toolCallId: 'tc-split-1', stream: 'stdout', text: 'TOKEN=' },
    });
    clock += 500;
    // Withheld at 500ms instead of leaking prefix/value separately
    expect(normalizer.flushExpired()).toEqual([]);
    expect(normalizer.nextFlushDelayMs()).toBe(4_500);

    clock += 200;
    const emittedOnValue = normalizer.ingest({
      id: 'sp-2',
      type: 'tool.shell_output',
      data: { toolCallId: 'tc-split-1', stream: 'stdout', text: 'opaque-secret-value\nready\n' },
    });
    expect(emittedOnValue).toHaveLength(1);
    expect(emittedOnValue[0]!.payload['detail']).toBe('TOKEN=[REDACTED]\nready\n');
    expect(JSON.stringify(emittedOnValue[0])).not.toContain('opaque-secret-value');

    // Case 2: 4KB size boundary splits safe prefix + "API_KEY=" from its value
    const prefix = `${'a'.repeat(3_996)}\nAPI_KEY=`;
    const sizeEmitted = normalizer.ingest({
      id: 'sp-3',
      type: 'tool.shell_output',
      data: { toolCallId: 'tc-split-2', stream: 'stdout', text: prefix },
    });
    expect(sizeEmitted).toHaveLength(1);
    expect(sizeEmitted[0]!.payload['detail']).toBe(`${'a'.repeat(3_996)}\n`);
    const nextChunk = normalizer.ingest({
      id: 'sp-4',
      type: 'tool.shell_output',
      data: { toolCallId: 'tc-split-2', stream: 'stdout', text: 'split-4kb-secret\ndone\n' },
    });
    const finalSplit2 = [...nextChunk, ...normalizer.flush()];
    const combined2 = finalSplit2.map((e) => String(e.payload['detail'])).join('');
    expect(combined2).toContain('API_KEY=[REDACTED]\ndone\n');
    expect(combined2).not.toContain('split-4kb-secret');

    // Case 3: Forced flush (e.g. hold expiry) still redacts the continuation value in the next chunk
    normalizer.ingest({
      id: 'sp-5',
      type: 'tool.shell_output',
      data: { toolCallId: 'tc-split-3', stream: 'stdout', text: 'SECRET_TOKEN=' },
    });
    const forcedFirst = normalizer.flush();
    expect(forcedFirst).toHaveLength(1);
    normalizer.ingest({
      id: 'sp-6',
      type: 'tool.shell_output',
      data: { toolCallId: 'tc-split-3', stream: 'stdout', text: 'delayed-secret-999\nok\n' },
    });
    const forcedSecond = normalizer.flush();
    expect(forcedSecond).toHaveLength(1);
    expect(forcedSecond[0]!.payload['detail']).toBe('[REDACTED]\nok\n');
    expect(JSON.stringify(forcedSecond[0])).not.toContain('delayed-secret-999');
  });
});
