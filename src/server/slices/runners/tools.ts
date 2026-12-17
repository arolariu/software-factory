import { redactSecrets } from '../../core/security/activity-redact.js';
import {
  escapeJsonUntrusted,
  fenceUntrusted,
} from '../../core/security/text-neutralizer.js';
import { isSafeRepoRelativePath } from '../runs/module.js';
import {
  BUILTIN_TOOL_CALL_ID_TTL_MS,
  MAX_FINDINGS_PER_RUN,
  PROGRESS_MAX_CHARS,
  PROGRESS_MIN_INTERVAL_MS,
  SANITIZE_CONTROL_CHARS_PATTERN,
} from './constants.js';
import type { ByocLeaseStore } from './leases.js';
import type {
  ByocFindingInput,
  ByocLeaseRecord,
  ByocLeaseRole,
  ByocQuestionRecord,
  OkResult,
  QuestionAskParams,
  ToolCallParams,
  ToolCallResult,
} from './types.js';

export { MAX_FINDINGS_PER_RUN, PROGRESS_MAX_CHARS, PROGRESS_MIN_INTERVAL_MS };
export type { ByocFindingInput };

/** Dependencies for {@link createByocBuiltinTools}. */
export interface ByocBuiltinToolsDeps {
  leases: Pick<ByocLeaseStore, 'askQuestion'>;
  getRunContext?: ((runId: string, sessionRowId: string, role: ByocLeaseRole) => Record<string, unknown> | null) | undefined;
  recordProgress?: ((runId: string, sessionRowId: string, status: string) => void) | undefined;
  recordFinding?: ((runId: string, sessionRowId: string, finding: ByocFindingInput) => void) | undefined;
  onQuestionAsked?: ((question: ByocQuestionRecord) => void) | undefined;
  onLeaseChanged?: ((lease: ByocLeaseRecord) => void) | undefined;
  now?: (() => number) | undefined;
}

/** Handler for built-in factory BYOC tools (`get_run_context`, `report_progress`, `report_finding`) and `question.ask`. */
export interface ByocBuiltinTools {
  handleToolCall(lease: ByocLeaseRecord, params: ToolCallParams): ToolCallResult;
  handleQuestionAsk(lease: ByocLeaseRecord, params: QuestionAskParams): OkResult;
  clearRun(runId: string): void;
}

function sanitizeAndCap(raw: string, maxChars: number): string {
  const cleaned = redactSecrets(raw.replace(SANITIZE_CONTROL_CHARS_PATTERN, ' ').replace(/\s+/g, ' ').trim());
  const chars = Array.from(cleaned);
  return chars.length <= maxChars ? cleaned : chars.slice(0, maxChars).join('');
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Creates the built-in BYOC tool and owner-question handler with idempotent `callId` caching and rate caps. */
export function createByocBuiltinTools(deps: ByocBuiltinToolsDeps): ByocBuiltinTools {
  const {
    leases,
    getRunContext,
    recordProgress,
    recordFinding,
    onQuestionAsked,
    onLeaseChanged,
  } = deps;
  const now = deps.now ?? Date.now;

  const lastProgressAtBySession = new Map<string, { runId: string; at: number }>();
  const findingCountByRun = new Map<string, number>();
  const seenCallsBySession = new Map<string, { runId: string; calls: Map<string, { at: number; result: ToolCallResult }> }>();

  function getCachedCall(sessionRowId: string, callId: string, at: number): ToolCallResult | null {
    const entry = seenCallsBySession.get(sessionRowId);
    if (!entry) return null;
    for (const [id, item] of entry.calls) {
      if (at - item.at >= BUILTIN_TOOL_CALL_ID_TTL_MS) entry.calls.delete(id);
    }
    return entry.calls.get(callId)?.result ?? null;
  }

  function cacheCall(
    runId: string,
    sessionRowId: string,
    callId: string,
    at: number,
    result: ToolCallResult,
  ): ToolCallResult {
    let entry = seenCallsBySession.get(sessionRowId);
    if (!entry) {
      entry = { runId, calls: new Map() };
      seenCallsBySession.set(sessionRowId, entry);
    }
    entry.calls.set(callId, { at, result });
    return result;
  }

  function handleGetRunContext(lease: ByocLeaseRecord, callId: string): ToolCallResult {
    const context = getRunContext?.(lease.runId, lease.sessionRowId, lease.role) ?? null;
    if (!context) {
      return {
        callId,
        outcome: 'failed',
        code: 'CONTEXT_UNAVAILABLE',
        message: 'Run context is not available.',
      };
    }
    const redactedJson = redactSecrets(escapeJsonUntrusted(context));
    const fenced = fenceUntrusted('run-context', redactedJson);
    return {
      callId,
      outcome: 'ok',
      content: [{ type: 'text', text: fenced }],
      structuredContent: { fencedContext: fenced },
    };
  }

  function handleReportProgress(
    lease: ByocLeaseRecord,
    callId: string,
    args: Record<string, unknown>,
    at: number,
  ): ToolCallResult {
    if (lease.role !== 'implementer' && lease.role !== 'resolver') {
      return {
        callId,
        outcome: 'refused',
        code: 'TOOL_NOT_ALLOWED',
        message: 'report_progress is only available to implementer and resolver roles.',
      };
    }
    const rawStatus = args['status'];
    if (typeof rawStatus !== 'string') {
      return {
        callId,
        outcome: 'refused',
        code: 'INVALID_INPUT',
        message: 'report_progress requires a non-empty status string.',
      };
    }
    const status = sanitizeAndCap(rawStatus, PROGRESS_MAX_CHARS);
    if (status.length === 0) {
      return {
        callId,
        outcome: 'refused',
        code: 'INVALID_INPUT',
        message: 'report_progress requires a non-empty status string.',
      };
    }
    const last = lastProgressAtBySession.get(lease.sessionRowId);
    if (last && at - last.at < PROGRESS_MIN_INTERVAL_MS) {
      return {
        callId,
        outcome: 'refused',
        code: 'RATE_LIMITED',
        message: 'Progress can be reported at most once per minute.',
      };
    }
    lastProgressAtBySession.set(lease.sessionRowId, { runId: lease.runId, at });
    recordProgress?.(lease.runId, lease.sessionRowId, status);
    return {
      callId,
      outcome: 'ok',
      content: [{ type: 'text', text: 'Progress recorded.' }],
      structuredContent: { recorded: true, status },
    };
  }

  function handleReportFinding(
    lease: ByocLeaseRecord,
    callId: string,
    args: Record<string, unknown>,
  ): ToolCallResult {
    const rawPath = args['path'];
    const rawSummary = args['summary'];
    const rawSuggestion = args['suggestion'];
    if (
      typeof rawPath !== 'string' ||
      typeof rawSummary !== 'string' ||
      typeof rawSuggestion !== 'string'
    ) {
      return {
        callId,
        outcome: 'refused',
        code: 'INVALID_INPUT',
        message: 'report_finding requires path, summary, and suggestion strings.',
      };
    }
    const path = rawPath.trim();
    const summary = sanitizeAndCap(rawSummary, 500);
    const suggestion = sanitizeAndCap(rawSuggestion, 1000);
    if (!isSafeRepoRelativePath(path) || summary.length === 0 || suggestion.length === 0) {
      return {
        callId,
        outcome: 'refused',
        code: 'INVALID_INPUT',
        message: 'report_finding requires a safe repository-relative path and non-empty summary and suggestion.',
      };
    }

    const currentCount = findingCountByRun.get(lease.runId) ?? 0;
    if (currentCount >= MAX_FINDINGS_PER_RUN) {
      return {
        callId,
        outcome: 'refused',
        code: 'FINDING_LIMIT_REACHED',
        message: `Maximum of ${MAX_FINDINGS_PER_RUN} findings per run reached.`,
      };
    }

    const rawSeverity = args['severity'];
    const severity =
      rawSeverity === 'high' || rawSeverity === 'medium' || rawSeverity === 'low'
        ? rawSeverity
        : undefined;
    const rawLine = args['line'];
    const line = typeof rawLine === 'number' && Number.isInteger(rawLine) && rawLine >= 1 ? rawLine : undefined;

    const nextCount = currentCount + 1;
    findingCountByRun.set(lease.runId, nextCount);
    recordFinding?.(lease.runId, lease.sessionRowId, {
      path,
      summary,
      suggestion,
      ...(severity !== undefined ? { severity } : {}),
      ...(line !== undefined ? { line } : {}),
    });

    return {
      callId,
      outcome: 'ok',
      content: [{ type: 'text', text: 'Finding recorded.' }],
      structuredContent: { recorded: true, count: nextCount },
    };
  }

  return {
    handleToolCall(lease: ByocLeaseRecord, params: ToolCallParams): ToolCallResult {
      const at = now();
      const cached = getCachedCall(lease.sessionRowId, params.callId, at);
      if (cached) return cached;

      const args = isPlainRecord(params.arguments) ? params.arguments : {};
      let result: ToolCallResult;
      switch (params.tool) {
        case 'get_run_context':
          result = handleGetRunContext(lease, params.callId);
          break;
        case 'report_progress':
          result = handleReportProgress(lease, params.callId, args, at);
          break;
        case 'report_finding':
          result = handleReportFinding(lease, params.callId, args);
          break;
        default:
          result = {
            callId: params.callId,
            outcome: 'refused',
            code: 'TOOL_NOT_ALLOWED',
            message: 'Tool is not an allowed built-in tool.',
          };
          break;
      }

      return cacheCall(lease.runId, lease.sessionRowId, params.callId, at, result);
    },

    handleQuestionAsk(lease: ByocLeaseRecord, params: QuestionAskParams): OkResult {
      const outcome = leases.askQuestion({
        id: params.questionId,
        runId: lease.runId,
        leaseId: lease.id,
        sessionRowId: lease.sessionRowId,
        question: params.question,
        choices: params.choices,
      });
      if (outcome.created) {
        onQuestionAsked?.(outcome.question);
        onLeaseChanged?.(outcome.lease);
      }
      return { ok: true };
    },

    clearRun(runId: string): void {
      findingCountByRun.delete(runId);
      for (const [sessionId, entry] of [...lastProgressAtBySession]) {
        if (entry.runId === runId) lastProgressAtBySession.delete(sessionId);
      }
      for (const [sessionId, entry] of [...seenCallsBySession]) {
        if (entry.runId === runId) seenCallsBySession.delete(sessionId);
      }
    },
  };
}
