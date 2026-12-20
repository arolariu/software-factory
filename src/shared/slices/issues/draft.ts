import {
  BRAINSTORM_CORRECTIONS,
  DRAFT_FAILURE_CATEGORIES,
  DRAFT_MODES,
  DRAFT_UNCHANGED_SUFFIX,
} from './constants.js';

export function brainstormTurns(agents: number) {
  const normal = 2 * agents + 1;
  return { normal, maximum: normal + BRAINSTORM_CORRECTIONS };
}

/** Normalized failure category produced when classifying AI drafting errors across server and browser boundaries. */
export type DraftFailureCategory = (typeof DRAFT_FAILURE_CATEGORIES)[number];

/** Whole-draft AI assistance mode (`generate` vs `enhance`). */
export type DraftMode = (typeof DRAFT_MODES)[number];

const draftFailureCategories = new Set<DraftFailureCategory>(DRAFT_FAILURE_CATEGORIES);

const categoryOf = (error: unknown): DraftFailureCategory | undefined => {
  if (typeof error !== 'object' || error === null || !('category' in error)) return undefined;
  return typeof error.category === 'string' &&
    draftFailureCategories.has(error.category as DraftFailureCategory)
    ? (error.category as DraftFailureCategory)
    : undefined;
};

const codeOf = (error: unknown): string => {
  if (typeof error !== 'object' || error === null || !('code' in error)) return '';
  return typeof error.code === 'string' ? error.code.toUpperCase() : '';
};

const nameOf = (error: unknown): string => {
  if (typeof error !== 'object' || error === null || !('name' in error)) return '';
  return typeof error.name === 'string' ? error.name.toUpperCase() : '';
};

const messageOf = (error: unknown): string => {
  if (typeof error !== 'object' || error === null || !('message' in error)) return '';
  return typeof error.message === 'string' ? error.message : '';
};

const statusOf = (error: unknown): number => {
  if (typeof error !== 'object' || error === null) return 0;
  if ('status' in error && typeof error.status === 'number') return error.status;
  if ('statusCode' in error && typeof error.statusCode === 'number') return error.statusCode;
  return 0;
};

const matches = (error: unknown, expression: RegExp): boolean =>
  expression.test(`${codeOf(error)} ${nameOf(error)} ${messageOf(error)}`);

/** Classifies an arbitrary drafting error object or exception into a bounded {@link DraftFailureCategory}. */
export function classifyDraftFailure(error: unknown): DraftFailureCategory {
  const explicitCategory = categoryOf(error);
  if (explicitCategory) return explicitCategory;
  const code = codeOf(error);
  if (draftFailureCategories.has(code.toLowerCase() as DraftFailureCategory)) {
    return code.toLowerCase() as DraftFailureCategory;
  }
  if (['INVALID_REQUEST', 'DRAFT_INVALID_REQUEST'].includes(code)) return 'invalid_input';
  if (['DRAFT_INVALID_RESPONSE', 'INVALID_AI_RESPONSE'].includes(code)) return 'invalid_response';
  if (
    ['ETIMEDOUT', 'ERR_SOCKET_CONNECTION_TIMEOUT', 'PROVIDER_TIMEOUT'].includes(code) ||
    nameOf(error).includes('TIMEOUT') ||
    [408, 504].includes(statusOf(error)) ||
    matches(error, /\b(?:408|504|deadline|timed?\s*out|timeout)\b/i)
  ) {
    return 'timeout';
  }
  if (
    ['AbortError', 'CanceledError', 'CancelledError'].includes(
      error instanceof Error ? error.name : '',
    ) ||
    /^(?:CANCELLED|CANCELED|ABORTED|ABORT_ERROR)$/.test(code) ||
    matches(error, /\babort(?:ed)?\b|\bcancell?ed\b/i)
  ) {
    return 'cancelled';
  }
  if (
    code === 'RATE_LIMITED' ||
    statusOf(error) === 429 ||
    matches(error, /\b429\b|rate.?limit/i)
  ) {
    return 'rate_limit';
  }
  if (code.includes('QUOTA') || matches(error, /\bquota\b|insufficient credits/i)) return 'quota';
  if (
    [
      'COPILOT_REAUTH_REQUIRED',
      'GRANT_REAUTH_REQUIRED',
      'AUTH_REQUIRED',
      'ACCESS_DENIED',
      'ACCESS_UNVERIFIED',
    ].includes(code) ||
    [401, 403].includes(statusOf(error)) ||
    matches(error, /\b(?:401|403|unauthori[sz]ed|forbidden|reauthori[sz])/i)
  ) {
    return 'auth';
  }
  if (
    code === 'PROVIDER_ERROR' ||
    ['NETWORK_ERROR', 'FETCH_FAILED', 'ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'EAI_AGAIN'].includes(
      code,
    ) ||
    matches(error, /\bnetwork\b|fetch failed|connection (?:failed|reset|refused)|dns\b/i)
  ) {
    return 'network';
  }
  return 'unknown';
}

/** Returns `true` when a {@link DraftFailureCategory} warrants bounded retry (`invalid_response` or `network`). */
export function shouldRetryDraftFailure(category: DraftFailureCategory): boolean {
  return category === 'invalid_response' || category === 'network';
}

/** Formats an actionable, single-line failure message assuring the owner that their draft was preserved. */
export function draftFailureMessage(category: DraftFailureCategory, mode: DraftMode): string {
  const action = mode === 'generate' ? 'generate a work item' : 'enhance the work item';
  const sentences: Record<DraftFailureCategory, string> = {
    invalid_response: `AI could not ${action} with a valid response. Shorten the draft and try again. ${DRAFT_UNCHANGED_SUFFIX}`,
    timeout: `AI took too long to ${action}. Shorten the draft and try again. ${DRAFT_UNCHANGED_SUFFIX}`,
    network: `The connection to AI failed while trying to ${action}. Check your connection and try again. ${DRAFT_UNCHANGED_SUFFIX}`,
    auth: `Copilot access is unavailable. Check your sign-in or reconnect Copilot in Settings, then try again. ${DRAFT_UNCHANGED_SUFFIX}`,
    rate_limit: `Too many AI draft requests are running right now. Wait a moment and try again. ${DRAFT_UNCHANGED_SUFFIX}`,
    quota: `Your Copilot quota is unavailable or exhausted. Review your quota, then try again. ${DRAFT_UNCHANGED_SUFFIX}`,
    cancelled: `The AI request was cancelled. Try again when you are ready. ${DRAFT_UNCHANGED_SUFFIX}`,
    invalid_input: `The draft input is too large or invalid. Shorten the description or labels, then try again. ${DRAFT_UNCHANGED_SUFFIX}`,
    unknown: `AI could not ${action} because of an unexpected error. Try again; if it repeats, check the server logs. ${DRAFT_UNCHANGED_SUFFIX}`,
  };
  return sentences[category].trim();
}
