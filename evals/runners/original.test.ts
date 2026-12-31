import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { freezeRanking, rankingDataset, revisions } from '../experiments/ranking.js';
import { fingerprint } from '../experiments/embedding.js';
import { verifyOriginal } from '../experiments/originals.js';
import { archive } from './archive.js';
import { inspect, measure, timings, type Observation } from './search.js';

const id = Number(process.env['SF_EVAL_RECIPE']);
if (id !== 212 && id !== 213) throw new Error('Expected an original reader number');
const revision = revisions[id];
const families = freezeRanking();
const rows: Observation[] = [];
const costs: (ReturnType<typeof timings> & { publishMs: number })[] = [];
let original: Awaited<ReturnType<typeof archive>>;

beforeAll(async () => { original = await archive(revision); });

for (const [n, repo] of families.entries()) {
  it(`indexes and verifies original #${id} repository ${n + 1}`, async () => {
    const fixture = await original.fixture(new Map(Object.entries(repo.files)));
    const { service, owner, connectionId, state } = fixture;
    try {
      const start = performance.now();
      expect((await fixture.index()).state).toBe('current');
      const publishMs = performance.now() - start;
      const index = inspect(repo, original.decode(state.tree).files);
      const run = await measure(repo, index, { service, owner, id: connectionId, commit: state.source }, 'original');
      expect(state.writes).toBe(1);
      rows.push(...run.rows);
      costs.push({ publishMs, ...timings(state.tree, run) });
    } finally {
      service.stop();
    }
  });
}

afterAll(() => {
  try {
    if (costs.length !== families.length) return;
    const result = { revision, dataset: rankingDataset, model: original.modelPin, rows };
    mkdirSync('evals/reports', { recursive: true });
    const bytes = Buffer.from(JSON.stringify(result) + '\n');
    writeFileSync(join('evals/reports', `original-${id}.json`), bytes);
    writeFileSync(join('evals/reports', `costs-${id}.json`), JSON.stringify({
      fingerprint: fingerprint(result), node: process.version, platform: process.platform, arch: process.arch,
      peakKiB: process.resourceUsage().maxRSS, costs,
    }, null, 2) + '\n');
    verifyOriginal(id, bytes);
  } finally {
    original?.dispose();
  }
});
