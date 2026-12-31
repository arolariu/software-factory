import { expect, it, onTestFinished, vi } from 'vitest';
import { evaluationFixture } from '../../src/server/slices/repository-information/evaluation.test-helper.js';
import { validateSnapshot } from '../../src/server/slices/repository-information/snapshot.js';
import type { Repository } from '../experiments/ranking.js';
import { inspect, measure } from '../runners/search.js';

it('checks actual post-admission resolution and refuses substituted bytes even on the right path', async () => {
  const answer = { path: 'tools.ts', kind: 'declaration' as const, start: 16, end: 22, text: 'Rotate()' };
  const repo: Repository = {
    name: 'test', suite: 'english', files: { 'tools.ts': 'export function Rotate() {}' }, spans: [answer],
    cases: [{ text: 'Rotate', control: 'literal', direction: 'en-en', answer }],
  };
  const { index, service, state, connectionId: id, owner } = await evaluationFixture(new Map(Object.entries(repo.files)));
  onTestFinished(service.stop);
  expect((await index()).state).toBe('current');
  const records = inspect(repo, validateSnapshot(state.tree).files);
  const run = () => measure(repo, records, { service, owner, id, commit: state.source }, 'current');
  expect((await run()).rows).toMatchObject([{ candidates: [0], ordered: [0], hits: [0], labels: ['direct'] }]);
  const resolve = service.resolve;
  using change = vi.spyOn(service, 'resolve').mockImplementationOnce(async (...args) => ({
    ...await resolve(...args), text: 'Rotate(count)',
  }));
  await expect(run()).rejects.toThrow('Unverified resolution');
  expect(change).toHaveBeenCalledOnce();
});
