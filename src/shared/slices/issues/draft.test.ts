import { describe, expect, it } from 'vitest';
import {
  classifyDraftFailure,
  draftFailureMessage,
  shouldRetryDraftFailure,
  type DraftFailureCategory,
} from './draft.js';

describe('draft failure classification', () => {
  it.each([
    [{ code: 'DRAFT_INVALID_RESPONSE' }, 'invalid_response'],
    [{ name: 'TimeoutError', message: 'deadline exceeded' }, 'timeout'],
    [new DOMException('The operation was aborted due to timeout', 'TimeoutError'), 'timeout'],
    [{ code: 'ETIMEDOUT', message: 'connect ETIMEDOUT 192.0.2.1:443' }, 'timeout'],
    [{ status: 504 }, 'timeout'],
    [new TypeError('fetch failed: network connection reset'), 'network'],
    [{ code: 'PROVIDER_ERROR' }, 'network'],
    [{ code: 'COPILOT_REAUTH_REQUIRED' }, 'auth'],
    [{ status: 403 }, 'auth'],
    [new DOMException('Forbidden', 'AbortError'), 'cancelled'],
    [new DOMException('The operation was aborted', 'AbortError'), 'cancelled'],
    [{ code: 'RATE_LIMITED' }, 'rate_limit'],
    [{ code: 'RATE_LIMITED', status: 403 }, 'rate_limit'],
    [{ status: 429 }, 'rate_limit'],
    [{ code: 'COPILOT_QUOTA_EXCEEDED' }, 'quota'],
    [{ category: 'invalid_response', code: 'PROVIDER_ERROR' }, 'invalid_response'],
    [{ code: 'INVALID_REQUEST' }, 'invalid_input'],
    [{ code: 'quota' }, 'quota'],
    [{ code: 'TIMEOUT' }, 'timeout'],
    [{ category: 'bogus', code: 'RATE_LIMITED' }, 'rate_limit'],
    [{ category: 123, name: 456, message: 789, statusCode: '504' }, 'unknown'],
    [{ statusCode: 408 }, 'timeout'],
    [{ statusCode: 429 }, 'rate_limit'],
    [{ statusCode: 401 }, 'auth'],
    [null, 'unknown'],
    ['network failure', 'unknown'],
    [new Error('mystery failure'), 'unknown'],
  ] as const)('classifies %# as %s', (error, category) => {
    expect(classifyDraftFailure(error)).toBe(category);
  });

  it('retries malformed output and transient network/provider failures only', () => {
    const categories: DraftFailureCategory[] = [
      'invalid_response',
      'timeout',
      'network',
      'auth',
      'rate_limit',
      'quota',
      'cancelled',
      'invalid_input',
      'unknown',
    ];
    expect(categories.filter(shouldRetryDraftFailure)).toEqual(['invalid_response', 'network']);
  });
});

it.each([
  'invalid_response',
  'timeout',
  'network',
  'auth',
  'rate_limit',
  'quota',
  'cancelled',
  'invalid_input',
  'unknown',
] as const)('maps %s to distinct trimmed actionable text preserving the draft', (category) => {
  for (const mode of ['generate', 'enhance'] as const) {
    const message = draftFailureMessage(category, mode);
    expect(message).toBe(message.trim());
    expect(message).toMatch(/try again/i);
    expect(message.endsWith('Your draft was left unchanged.')).toBe(true);
    expect(message).not.toContain('\n');
  }
});

it('uses a distinct message for each failure category', () => {
  const categories: DraftFailureCategory[] = [
    'invalid_response',
    'timeout',
    'network',
    'auth',
    'rate_limit',
    'quota',
    'cancelled',
    'invalid_input',
    'unknown',
  ];
  expect(new Set(categories.map((category) => draftFailureMessage(category, 'enhance'))).size).toBe(
    categories.length,
  );
});
