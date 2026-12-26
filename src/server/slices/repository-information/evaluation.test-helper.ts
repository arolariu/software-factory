import { connectedFixture } from '../repo-connectors/local-git/fixtures.test-helper.js';
import { ApiFailure } from '../../core/http/problems.js';
import { sha256Hex } from '../../core/security/digest.js';
import { createRepositoryInformationModule } from './module.js';
import type { InformationDeps, SnapshotTree, SourceReader } from './types.js';

export const corpusV1 = new Map([
  ['README.md', 'cancel ongoing work'],
  ['docs/duplicate.md', 'cancel ongoing work'],
  ['docs/recipes.md', 'blueberry pie recipe'],
  ['Writer.ts', 'export function ReconcileWriter() { return hiddenCanary(); }'],
]);

export async function evaluationFixture(texts = corpusV1) {
  const { db, binding, owner, connectionId } = await connectedFixture();
  const state = { allowed: true, reads: 0, sourceReads: 0, lists: 0, writes: 0, head: null as string | null,
    source: 'b'.repeat(40), tree: new Map<string, string>(), generation: binding.generation };
  const reader: SourceReader = {
    pin: async () => ({ repositoryId: '42', ref: 'refs/heads/trunk', commit: state.source }),
    list: async () => {
      state.lists++;
      return [...texts].map(([path, text]) => ({ path, blob: sha256Hex(text).slice(0, 40), size: Buffer.byteLength(text) }));
    },
    read: async (_, file) => {
      state.sourceReads++;
      return Buffer.from(texts.get(file.path)!);
    },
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
  const deps: InformationDeps = { db, async access() {
    if (!state.allowed) throw new ApiFailure('ACCESS_DENIED');
    return { git, reader, generation: state.generation, writable: true, author: 'Fixture' };
  } };
  const service = createRepositoryInformationModule(deps);
  async function index() {
    const status = await service.status(owner, connectionId);
    return service.start(owner, connectionId, {
      generation: state.generation, expectedHead: state.head, expectedSource: status.source!,
      action: state.head ? 'reindex' : 'index', requestId: String(state.writes + 1),
    });
  }
  return { service, deps, index, state, owner, connectionId };
}
