import { createHash } from 'node:crypto';
import { connectedFixture } from '../repo-connectors/local-git/fixtures.test-helper.js';
import type { Requester } from '../../../shared/core/types.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { createRepositoryInformationModule } from './module.js';
import { fixtureStore } from './syntax.test-helper.js';
import type { InformationDeps, ResolvedEvidence, SnapshotTree, SourceReader } from './types.js';
import type { IndexedFile } from './shards.js';
import { proseTerms } from './lexical.js';
import { syntheticEmbedding } from './encoder.test-helper.js';

type Answer = Pick<ResolvedEvidence, 'path' | 'kind' | 'start' | 'end' | 'text'>;

export function answerRank(resolved: readonly Answer[], gold: Answer) {
  return 1 + resolved.findIndex(entry => entry.path === gold.path && entry.kind === gold.kind
    && entry.start === gold.start && entry.end === gold.end && entry.text === gold.text);
}

// Ranks are one-based. Zero and ranks outside the eight returned slots are misses even for MRR.
export function metrics(ranks: readonly number[]) {
  const within = (limit: number) => ranks.filter(rank => rank > 0 && rank <= limit).length;
  const mrr = ranks.reduce((sum, rank) => sum + (rank > 0 && rank <= 8 ? 1 / rank : 0), 0) / ranks.length;
  return { first: within(1), top3: within(3), top8: within(8), mrr };
}

export function macro(groups: readonly (readonly number[])[]) {
  const scores = groups.map(ranks => {
    const { mrr, top8 } = metrics(ranks);
    return { mrr, recall8: top8 / ranks.length };
  });
  const mean = (key: 'mrr' | 'recall8') => scores.reduce((sum, score) => sum + score[key], 0) / scores.length;
  return { mrr: mean('mrr'), recall8: mean('recall8') };
}

export function embeddingControls() {
  const files = new Map([
    ['README.md', ' '],
    ['a.md', 'Return borrowed books to the library before closing time.'],
    ['b.md', 'Measure the temperature of seawater near the coast.'],
    ['c.md', 'Les abeilles transportent le pollen entre les fleurs du jardin.'],
    ['d.md', 'Réparation des freins de vélo'],
    ['e.md', '地震发生时躲在坚固的桌子下面。'],
    ['f.md', '用望远镜观察月球表面的环形山。'.repeat(16)],
    ['g.md', 'The library sells secondhand books.'],
    ['h.md', '海水盐度的测量方法。'],
    ['i.md', 'Conserver le miel dans un récipient fermé.'],
    ['j.md', 'Gonfler les pneus du vélo.'],
    ['k.md', '地震预警系统的安装步骤。'],
    ['l.md', 'Tracking the orbit of Mars.'],
    ['m.js', 'export function record海温(value) {}'],
  ]);
  const queries = new Map([
    ['a.md', 'Quand faut-il rendre les livres empruntés à la bibliothèque ?'],
    ['b.md', '如何测量海水温度？'],
    ['c.md', 'How do bees pollinate garden flowers?'],
    ['d.md', '怎样修理自行车刹车？'],
    ['e.md', 'Où se mettre à l’abri pendant un tremblement de terre ?'],
    ['f.md', 'Observe lunar craters through a telescope'],
  ]);
  return { files, queries };
}

export function embeddingInputs(records: readonly IndexedFile[]) {
  return records.flatMap(({ file, records, vectors }) => records.map((record, index) => {
    const bytes = Buffer.from(vectors[index]!.data, 'base64');
    const vector = new Float32Array(bytes.length / 4);
    for (let i = 0; i < vector.length; i++) vector[i] = bytes.readFloatLE(i * 4);
    return { path: file.path, kind: record.kind, terms: record.terms, vector };
  }));
}

export function overlap(query: string, terms: readonly string[]) {
  return proseTerms(query).filter(term => terms.includes(term)).length;
}

export const corpusV1 = new Map([
  ['README.md', 'cancel ongoing work'],
  ['docs/duplicate.md', 'cancel ongoing work'],
  ['docs/recipes.md', 'blueberry pie recipe'],
  ['Writer.ts', 'export function ReconcileWriter() { return hiddenCanary(); }'],
]);

export async function reviewAll(service: ReturnType<typeof createRepositoryInformationModule>, owner: Requester, id: string) {
  const signal = new AbortController().signal;
  let page = await service.discover(owner, id, signal);
  const discovery = page.fingerprint;
  const selected = page.groups.map(g => g.position);
  while (page.nextOffset !== null) {
    page = await service.discover(owner, id, signal, { fingerprint: discovery, offset: page.nextOffset });
    selected.push(...page.groups.map(g => g.position));
  }
  return { discovery, selected };
}

export async function evaluationFixture(texts = corpusV1, embedding = syntheticEmbedding()) {
  const { db, binding, owner, connectionId } = await connectedFixture();
  const state = { allowed: true, reads: 0, lists: 0, writes: 0, head: null as string | null,
    source: 'b'.repeat(40), tree: new Map<string, string>(), generation: binding.generation };
  const reader: SourceReader = {
    pin: async () => ({ repositoryId: '42', ref: 'refs/heads/trunk', commit: state.source }),
    list: async () => {
      state.lists++;
      return [...texts].map(([path, text]) => {
        const size = Buffer.byteLength(text);
        return { path, size, blob: createHash('sha1').update(`blob ${size}\0${text}`).digest('hex') };
      });
    },
    read: async (_, file) => Buffer.from(texts.get(file.path)!),
  };
  let commit = { message: '', parents: [] as string[], author: 'Fixture' };
  const git = {
    head: async () => state.head,
    commit: async () => commit,
    readTree: async () => { state.reads++; return state.tree; },
    async write(parent: string | null, _source: string, tree: SnapshotTree, message: string,
      _previous: SnapshotTree, dispatch?: () => void) {
      dispatch?.();
      state.tree = new Map(tree);
      state.head = sha256Hex(String(++state.writes)).slice(0, 40);
      commit = { author: 'Fixture', message, parents: parent ? [parent] : [] };
      return state.head;
    },
  };
  const deps: InformationDeps = { db, embedding, packs: await fixtureStore(), async access() {
    if (!state.allowed) throw new ApiFailure('ACCESS_DENIED');
    return { git, reader, generation: state.generation, writable: true, author: 'Fixture' };
  } };
  const service = createRepositoryInformationModule(deps);
  async function index() {
    const status = await service.discover(owner, connectionId, new AbortController().signal);
    return service.start(owner, connectionId, {
      generation: state.generation, expectedHead: state.head, expectedSource: status.source,
      discovery: status.fingerprint, selected: status.groups.map(g => g.position),
      action: state.head ? 'reindex' : 'index', requestId: String(state.writes + 1),
    });
  }
  return { service, deps, index, state, owner, connectionId };
}
