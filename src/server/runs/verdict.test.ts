import { expect, it } from 'vitest';
import type { Finding } from './types.js';
import { parseVerdict } from './verdict.js';

const fence = '```';
const reply = (block: unknown) => `The pull request is close.\n\n${fence}json\n${JSON.stringify(block)}\n${fence}\n`;
const finding: Finding = { severity: 'high', path: 'src/import.ts', summary: 'Rows are buffered.', suggestion: 'Stream them.' };
const schemaInvalid = { ok: false, reason: 'VERDICT_SCHEMA_INVALID' };

it('parses approve with no findings', () => {
  const verdict = { verdict: 'approve', findings: [] };
  expect(parseVerdict(reply(verdict))).toEqual({ ok: true, verdict });
});

it('parses changes_requested with a line', () => {
  const verdict = { verdict: 'changes_requested', findings: [{ ...finding, line: 42 }, { ...finding, severity: 'low' }] };
  expect(parseVerdict(reply(verdict))).toEqual({ ok: true, verdict });
});

it('rejects 21 findings', () => {
  const findings = (count: number) => Array.from({ length: count }, () => finding);
  expect(parseVerdict(reply({ verdict: 'changes_requested', findings: findings(20) }))).toMatchObject({ ok: true });
  expect(parseVerdict(reply({ verdict: 'changes_requested', findings: findings(21) }))).toEqual(schemaInvalid);
});

it('rejects severity critical', () => {
  expect(parseVerdict(reply({ verdict: 'changes_requested', findings: [{ ...finding, severity: 'critical' }] })))
    .toEqual(schemaInvalid);
});

it.each([
  ['an unknown verdict', { verdict: 'comment', findings: [] }],
  ['an extra key', { verdict: 'approve', findings: [], notes: 'None' }],
  ['a finding with an extra key', { verdict: 'approve', findings: [{ ...finding, author: 'octocat' }] }],
  ['line 0', { verdict: 'changes_requested', findings: [{ ...finding, line: 0 }] }],
  ['a fractional line', { verdict: 'changes_requested', findings: [{ ...finding, line: 1.5 }] }],
  ['an empty path', { verdict: 'changes_requested', findings: [{ ...finding, path: '' }] }],
  ['a path over 300 characters', { verdict: 'changes_requested', findings: [{ ...finding, path: 'p'.repeat(301) }] }],
  ['a summary over 500 characters', { verdict: 'changes_requested', findings: [{ ...finding, summary: 's'.repeat(501) }] }],
  ['a suggestion over 1,000 characters',
    { verdict: 'changes_requested', findings: [{ ...finding, suggestion: 's'.repeat(1_001) }] }],
])('rejects %s', (_case, verdict) => {
  expect(parseVerdict(reply(verdict))).toEqual(schemaInvalid);
});

it('rejects a missing block', () => {
  expect(parseVerdict('Approved; no changes needed.')).toEqual({ ok: false, reason: 'NO_VERDICT_BLOCK' });
});

it('rejects invalid JSON and blocks over 32,768 bytes', () => {
  expect(parseVerdict(`${fence}json\n{"verdict":\n${fence}`)).toEqual({ ok: false, reason: 'VERDICT_JSON_INVALID' });
  const atLimit = JSON.stringify({ verdict: 'approve', findings: [] }).padEnd(32_768);
  expect(parseVerdict(`${fence}json\n${atLimit}\n${fence}`)).toMatchObject({ ok: true });
  expect(parseVerdict(`${fence}json\n${atLimit} \n${fence}`)).toEqual({ ok: false, reason: 'VERDICT_TOO_LARGE' });
});
