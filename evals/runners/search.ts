import { hash } from 'node:crypto';
import type { evaluationFixture } from '../../src/server/slices/repository-information/evaluation.test-helper.js';
import { ordered } from './ranking-policy.js';
import type { IndexedFile } from '../../src/server/slices/repository-information/shards.js';
import type { EvidenceCandidate, EvidenceResult, SnapshotTree } from '../../src/server/slices/repository-information/types.js';
import type { Repository } from '../experiments/ranking.js';
import { answerRank } from '../scorers/spans.js';

type Adapter = Pick<Awaited<ReturnType<typeof evaluationFixture>>, 'service' | 'owner'> & { id: string; commit: string };
type Hit = Pick<EvidenceCandidate, 'id' | 'kind' | 'path' | 'start' | 'end'>;
export type Observation = {
  candidates: number[] | null;
  ordered: number[] | null;
  hits: number[];
  support: EvidenceResult['support'] | null;
  labels: ('direct' | 'related')[] | null;
  warning: EvidenceResult['warning'];
  excluded: number | null;
};

export function inspect(repo: Repository, files: readonly IndexedFile[]) {
  const index = new Map<string, { position: number; sourceId: string; blob: string }>();
  for (const { file, records } of files) {
    const source = Buffer.from(repo.files[file.path]!);
    if (file.blob !== hash('sha1', Buffer.concat([Buffer.from(`blob ${source.length}\0`), source]))) {
      throw new Error('Unexpected source blob');
    }
    for (const record of records) {
      const text = record.kind === 'section' ? source.toString('utf8', record.start, record.end) : record.signature;
      const position = answerRank(repo.spans, { ...record, path: file.path, text }) - 1;
      if (position < 0 || index.has(record.id)) throw new Error('Unexpected indexed span');
      index.set(record.id, { position, sourceId: record.sourceId, blob: file.blob });
    }
  }
  if (index.size !== repo.spans.length || new Set([...index.values()].map(row => row.position)).size !== index.size) {
    throw new Error('Missing or duplicated indexed span');
  }
  return index;
}

function checked(reason: string | null) {
  if (reason !== null && reason !== 'BELOW_THRESHOLD' && reason !== 'NO_MATCH') throw new Error(`Failed search: ${reason}`);
}

export async function measure(repo: Repository, index: ReturnType<typeof inspect>, adapter: Adapter, recipe: string) {
  const { service, owner, id, commit } = adapter;
  const signal = AbortSignal.timeout(1_800_000);
  const rows: Observation[] = [];
  const searchMs: number[] = [], resolveMs: number[] = [];
  function position(hit: Hit) {
    const ref = index.get(hit.id);
    const answer = ref && repo.spans[ref.position];
    if (!ref || !answer || hit.path !== answer.path || hit.kind !== answer.kind ||
        hit.start !== answer.start || hit.end !== answer.end) throw new Error('Unrecognized evidence identity');
    return ref.position;
  }
  async function search(text: string, excluded: string[]) {
    const start = performance.now();
    const result = await service.search(owner, id, { text, excluded }, signal);
    searchMs.push(performance.now() - start);
    checked(result.reason);
    const { hits, snapshot } = result;
    if (hits.length > 8 || !!hits.length !== (result.reason === null)) throw new Error('Invalid result size or reason');
    const resolved = [];
    for (const hit of hits) {
      const slot = position(hit);
      const before = performance.now();
      const value = await service.resolve(owner, id, { snapshot: snapshot!, id: hit.id, excluded }, signal);
      resolveMs.push(performance.now() - before);
      if (value.snapshot !== snapshot || value.commit !== commit || value.blob !== index.get(hit.id)!.blob ||
          value.id !== hit.id || position(value) !== slot || value.text !== repo.spans[slot]!.text) {
        throw new Error('Unverified resolution');
      }
      resolved.push(slot);
    }
    return { result, resolved };
  }
  for (const probe of repo.cases) {
    const { text } = probe;
    const { result, resolved } = await search(text, []);
    const discovery = recipe !== 'original' ? await service.candidates(owner, id, { text }, signal) : null;
    if (discovery) {
      checked(discovery.reason);
      if (result.hits.some(hit => !discovery.candidates.some(candidate => candidate.id === hit.id))) {
        throw new Error('Selection outside authorized discovery');
      }
    }
    const row: Observation = {
      candidates: discovery?.candidates.map(position) ?? null,
      ordered: discovery ? ordered(recipe, { text }, discovery.candidates).map(position) : null,
      hits: resolved, support: result.support ?? null,
      labels: result.support ? result.hits.map(hit => hit.support) : null, warning: result.warning ?? null,
      excluded: null,
    };
    if (probe.control === 'copy') {
      const isCopy = (slot: number) => repo.spans[slot]!.text.trimEnd() === probe.answer!.text.trimEnd();
      const twins = [...index].filter(([, ref]) => isCopy(ref.position));
      if (twins.length !== 2) throw new Error('Missing copy pair');
      const selected = result.hits.find(hit => isCopy(position(hit)));
      const [other, ref] = twins.find(([key]) => key !== selected?.id)!;
      row.excluded = 0;
      for (const key of [other, ref.sourceId]) {
        if (selected) {
          try {
            await service.resolve(owner, id, { snapshot: result.snapshot!, id: selected.id, excluded: [key] }, signal);
            row.excluded++;
          } catch (error) {
            if (!(error instanceof Error) || !('code' in error) ||
              !['ACTION_UNAVAILABLE', 'ACCESS_DENIED'].includes(String(error.code))) throw error;
          }
        }
        const after = await search(text, [key]);
        row.excluded += after.resolved.filter(isCopy).length;
        if (discovery) {
          const narrowed = await service.candidates(owner, id, { text, excluded: [key] }, signal);
          checked(narrowed.reason);
          row.excluded += narrowed.candidates.map(position).filter(isCopy).length;
        }
      }
    }
    rows.push(row);
  }
  return { rows, searchMs, resolveMs };
}

function distribution(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const percentile = (p: number) => sorted[Math.ceil(samples.length * p) - 1] ?? null;
  return { count: samples.length, p50: percentile(.50), p95: percentile(.95), maximum: percentile(1) };
}

export function timings(tree: SnapshotTree, run: Awaited<ReturnType<typeof measure>>) {
  return { searchMs: distribution(run.searchMs), resolveMs: distribution(run.resolveMs),
    coldSearchMs: run.searchMs[0], warmSearchMs: distribution(run.searchMs.slice(1)),
    indexBytes: [...tree.values()].reduce((sum, value) => sum + Buffer.byteLength(value), 0),
    shardBytes: Math.max(...[...tree].filter(([name]) => name.startsWith('records/')).map(([, text]) => Buffer.byteLength(text))) };
}
