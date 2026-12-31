import { mkdirSync, writeFileSync } from 'node:fs';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { evaluationFixture } from '../../src/server/slices/repository-information/evaluation.test-helper.js';
import { validateSnapshot } from '../../src/server/slices/repository-information/snapshot.js';
import type { EvidenceCandidate } from '../../src/server/slices/repository-information/types.js';
import { freezeRanking, rankingDataset, revisions } from '../experiments/ranking.js';
import { verifyCapture } from '../experiments/candidates.js';
import { archive } from './archive.js';
import { inspect } from './search.js';

const repos = freezeRanking();
const frames: { positions: number[]; candidates: readonly EvidenceCandidate[] }[] = [];
let control: Awaited<ReturnType<typeof archive>>;

beforeAll(async () => { control = await archive(revisions[212]); });

for (const [n, repo] of repos.entries()) {
  it(`captures authorized candidates without invoking the ranker for repository ${n + 1}`, async () => {
    const { service, connectionId, owner, index, state } = await evaluationFixture(new Map(Object.entries(repo.files)), control.embedding);
    try {
      expect((await index()).state).toBe('current');
      const records = inspect(repo, validateSnapshot(state.tree).files);
      for (const { text, control } of repo.cases) {
        if (control) continue;
        const { candidates, reason } = await service.candidates(owner, connectionId, { text }, AbortSignal.timeout(30_000));
        expect(reason).toBeNull();
        const positions = candidates.map(hit => records.get(hit.id)!.position);
        frames.push({ candidates, positions });
      }
    } finally {
      service.stop();
    }
  });
}

afterAll(() => {
  try {
    if (frames.length !== repos.flatMap(repo => repo.cases.filter(probe => !probe.control)).length) return;
    mkdirSync('evals/reports', { recursive: true });
    const capture = { dataset: rankingDataset, model: control.modelPin, frames };
    const bytes = Buffer.from(JSON.stringify(capture) + '\n');
    writeFileSync('evals/reports/candidates.json', bytes);
    verifyCapture(bytes);
  } finally {
    control?.dispose();
  }
});
