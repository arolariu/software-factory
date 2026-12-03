import { expect, it } from 'vitest';
import { lastJsonBlock, parsePlan, parsePlanDocument, type PlanProblem } from './plan.js';
import type { PlanPiece } from './types.js';

const fence = '```';
const piece = (id: string, dependsOn: string[] = []): PlanPiece => ({
  id, title: `Piece ${id}`, scope: `Change ${id}.`, acceptanceChecks: [`${id} works`], dependsOn,
});
const reply = (summary: string, block: unknown) => `${summary}\n\n${fence}json\n${JSON.stringify(block)}\n${fence}\n`;
const rejects = (text: string, reason: PlanProblem) => expect(parsePlan(text)).toMatchObject({ ok: false, reason });

it('parses a valid plan with a summary', () => {
  const pieces = [piece('p1'), piece('p2', ['p1'])];
  expect(parsePlan(reply('\n  Stream rows, then page them.  \n', { pieces }))).toEqual({
    ok: true, plan: { summary: 'Stream rows, then page them.', pieces },
  });
});

it('accepts a piece at every limit', () => {
  const full = {
    id: 'p-1'.padEnd(32, 'x'), title: 'T'.repeat(120), scope: 'S'.repeat(2_000),
    acceptanceChecks: Array.from({ length: 8 }, () => 'C'.repeat(300)), dependsOn: [],
  };
  expect(parsePlan(reply('Summary.', { pieces: [full] }))).toEqual({ ok: true, plan: { summary: 'Summary.', pieces: [full] } });
});

it('takes the last json block', () => {
  const plan = JSON.stringify({ pieces: [piece('p1')] });
  const draft = `Draft:\n${fence}json\n{"pieces":[]}\n${fence}\nFinal plan.\n`;
  const text = `${draft}  ${fence}json  \r\n${plan}\r\n  ${fence}\r\nDone.`;
  expect(lastJsonBlock(text)).toEqual({ before: draft, json: plan });
  expect(parsePlan(text)).toMatchObject({ ok: true, plan: { pieces: [piece('p1')] } });
  expect(lastJsonBlock(`${text}\n${fence}json\n{"pieces":`)).toBeNull();
});

it('rejects 0 and 7 pieces with PLAN_PIECE_COUNT', () => {
  const pieces = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'].map((id) => piece(id));
  rejects(reply('Summary.', { pieces: [] }), 'PLAN_PIECE_COUNT');
  rejects(reply('Summary.', { pieces }), 'PLAN_PIECE_COUNT');
  expect(parsePlan(reply('Summary.', { pieces: pieces.slice(0, 6) }))).toMatchObject({ ok: true });
});

it('rejects unknown keys with PLAN_SCHEMA_INVALID', () => {
  rejects(reply('Summary.', { pieces: [piece('p1')], notes: 'Extra' }), 'PLAN_SCHEMA_INVALID');
  rejects(reply('Summary.', { pieces: [{ ...piece('p1'), owner: 'octocat' }] }), 'PLAN_SCHEMA_INVALID');
});

it.each([
  ['an id that starts with a digit', [{ ...piece('p1'), id: '1p' }]],
  ['an id over 32 characters', [piece('p'.padEnd(33, 'x'))]],
  ['a repeated id', [piece('p1'), piece('p1')]],
  ['an empty title', [{ ...piece('p1'), title: '' }]],
  ['a title over 120 characters', [{ ...piece('p1'), title: 'T'.repeat(121) }]],
  ['a scope over 2,000 characters', [{ ...piece('p1'), scope: 'S'.repeat(2_001) }]],
  ['no acceptance checks', [{ ...piece('p1'), acceptanceChecks: [] }]],
  ['9 acceptance checks', [{ ...piece('p1'), acceptanceChecks: Array.from({ length: 9 }, () => 'Works') }]],
  ['an acceptance check over 300 characters', [{ ...piece('p1'), acceptanceChecks: ['C'.repeat(301)] }]],
  ['no dependsOn', [{ id: 'p1', title: 'T', scope: 'S', acceptanceChecks: ['C'] }]],
])('rejects %s with PLAN_SCHEMA_INVALID', (_case, pieces) => {
  rejects(reply('Summary.', { pieces }), 'PLAN_SCHEMA_INVALID');
});

it('rejects a cycle p1→p2→p1 with PLAN_CYCLE', () => {
  rejects(reply('Summary.', { pieces: [piece('p1', ['p2']), piece('p2', ['p1'])] }), 'PLAN_CYCLE');
  rejects(reply('Summary.', { pieces: [piece('p1'), piece('p2', ['p1', 'p3']), piece('p3', ['p2'])] }), 'PLAN_CYCLE');
});

it('rejects a dependency on a missing piece', () => {
  rejects(reply('Summary.', { pieces: [piece('p1', ['p3']), piece('p2')] }), 'PLAN_DEPENDENCY_INVALID');
});

it('rejects self-references and repeated dependencies with PLAN_DEPENDENCY_INVALID', () => {
  rejects(reply('Summary.', { pieces: [piece('p1', ['p1'])] }), 'PLAN_DEPENDENCY_INVALID');
  rejects(reply('Summary.', { pieces: [piece('p1'), piece('p2', ['p1', 'p1'])] }), 'PLAN_DEPENDENCY_INVALID');
});

it('rejects a 32,769-byte block with PLAN_TOO_LARGE', () => {
  const block = (json: string) => `Summary.\n${fence}json\n${json}\n${fence}`;
  const atLimit = JSON.stringify({ pieces: [piece('p1')] }).padEnd(32_768);
  expect(parsePlan(block(atLimit))).toMatchObject({ ok: true });
  const overLimit = atLimit.replace('Piece', 'Piecé');
  expect(overLimit).toHaveLength(32_768);
  rejects(block(overLimit), 'PLAN_TOO_LARGE');
});

it('rejects an empty summary with SUMMARY_MISSING', () => {
  expect(parsePlan(reply(' \n\t', { pieces: [piece('p1')] }))).toEqual({ ok: false, reason: 'SUMMARY_MISSING', summary: '' });
});

it('rejects a summary over 4,000 characters with SUMMARY_TOO_LONG', () => {
  expect(parsePlan(reply('🙂'.repeat(4_000), { pieces: [piece('p1')] }))).toMatchObject({ ok: true });
  rejects(reply('S'.repeat(4_001), { pieces: [piece('p1')] }), 'SUMMARY_TOO_LONG');
});

it('returns the summary with a failure', () => {
  expect(parsePlan(`  Two pieces.\n${fence}json\n{"pieces": [\n${fence}`)).toEqual({
    ok: false, reason: 'PLAN_JSON_INVALID', summary: 'Two pieces.',
  });
  expect(parsePlan('  I could not read the repository.\n')).toEqual({
    ok: false, reason: 'NO_PLAN_BLOCK', summary: 'I could not read the repository.',
  });
});

it('reads a plan document whose block holds the summary', () => {
  const pieces = [piece('p1'), piece('p2', ['p1'])];
  const specification = 'x'.repeat(5_000);
  expect(parsePlanDocument(reply(specification, { summary: 'S', pieces }))).toEqual({ ok: true, plan: { summary: 'S', pieces } });
  expect(parsePlanDocument(reply('', { summary: 'S'.repeat(4_000), pieces }))).toMatchObject({ ok: true });
});

it("refuses a plan document that breaks the block's rules", () => {
  const refuses = (text: string, reason: PlanProblem) => expect(parsePlanDocument(text)).toEqual({ ok: false, reason });
  const seven = ['p1', 'p2', 'p3', 'p4', 'p5', 'p6', 'p7'].map((id) => piece(id));
  refuses(reply('Specification.', { pieces: [piece('p1')] }), 'PLAN_SCHEMA_INVALID');
  refuses(reply('Specification.', { summary: '', pieces: [piece('p1')] }), 'PLAN_SCHEMA_INVALID');
  refuses(reply('Specification.', { summary: ' \n\t ', pieces: [piece('p1')] }), 'SUMMARY_MISSING');
  refuses(reply('Specification.', { summary: 'S'.repeat(4_001), pieces: [piece('p1')] }), 'PLAN_SCHEMA_INVALID');
  refuses(reply('Specification.', { summary: 'S', pieces: [piece('p1')], notes: 'Extra' }), 'PLAN_SCHEMA_INVALID');
  refuses(reply('Specification.', { summary: 'S', pieces: seven }), 'PLAN_PIECE_COUNT');
  refuses(reply('Specification.', { summary: 'S', pieces: [piece('p1', ['p2']), piece('p2', ['p1'])] }), 'PLAN_CYCLE');
  refuses('A specification without a block.', 'NO_PLAN_BLOCK');
});
