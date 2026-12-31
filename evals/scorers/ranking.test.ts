import { expect, it } from 'vitest';
import { freezeRanking, verifyRanking } from '../experiments/ranking.js';

it('rejects changed source bytes, edited answers and dropped questions before loading any model', () => {
  const input = freezeRanking();
  expect(input.filter(repo => repo.suite === 'english').length).toBeGreaterThan(1);
  for (const repo of input) {
    const cases = repo.cases.filter(item => item.control === null);
    expect(new Set(cases.map(item => item.direction)).size).toBe(repo.suite === 'english' ? 1 : 9);
    expect(new Set(cases.map(item => item.answer?.kind)).size).toBe(2);
    expect(new Set(repo.cases.map(item => item.control))).toEqual(new Set([null, 'negative', 'partial', 'literal', 'copy']));
    expect(repo.spans.length).toBeGreaterThan(16);
  }
  for (const change of [
    () => { input[0]!.files['README.md'] += ' '; },
    () => { input[1]!.cases[0]!.answer!.end--; },
    () => { input[2]!.cases.pop(); },
  ]) {
    const fresh = structuredClone(input);
    change();
    expect(() => verifyRanking(input)).toThrow('fingerprint');
    input.splice(0, input.length, ...fresh);
  }
});
