import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type SQLite from 'better-sqlite3';
import type { Static, TSchema } from 'typebox';
import Value from 'typebox/value';
import {
  assertLocalPath, LocalCounters, LocalManifest, type LocalEntry,
} from '../../../../shared/slices/artifacts/local-records.js';
import { ATTACHMENT_MAX_BYTES, RUN_SNAPSHOT_MAX_BYTES } from '../../../../shared/slices/artifacts/constants.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { sha256Hex } from '../../../core/security/digest.js';
import { createArtifactEffectStore } from '../../artifacts/module.js';
import { gitBytes, gitText } from './git.js';
import { branchHead, commitRefs, isAncestor, objectId, type GitRoot, type RefChange } from './refs.js';
import { checkLocalConfig, checkRepository } from './repository.js';
import { createLocalGitStore, type LocalBinding, type LocalOperation } from './store.js';
import { readBlobGroup } from './tracker-blobs.js';

export type LocalTarget = Omit<LocalBinding, 'head'>;
export interface TrackerMutation {
  entries: readonly LocalEntry[];
  value: string;
  refs?: readonly RefChange[];
  batch?: { id: string; issueUrl: string };
  onPrepared?: () => void;
}
type Receipt = Pick<TrackerMutation, 'value' | 'batch'> & { refs: RefChange[] };
type LoadPaths = () => Promise<ReadonlyMap<string, string>>;

const writers = new Map<string, Promise<void>>();

async function serialized<T>(key: string, work: () => Promise<T>): Promise<T> {
  const previous = writers.get(key);
  let release!: () => void;
  const pending = new Promise<void>((done) => { release = done; });
  writers.set(key, pending);
  await previous;
  try {
    return await work();
  } finally {
    release();
    if (writers.get(key) === pending) writers.delete(key);
  }
}

export function jsonEntry(path: string, value: unknown): LocalEntry {
  return { path: assertLocalPath(path), bytes: Buffer.from(`${JSON.stringify(value)}\n`) };
}

export function initialRecords(repositoryId: string, ownerAlias: string, ownerMarker: string): LocalEntry[] {
  const manifest: LocalManifest = {
    kind: 'software-factory-classic-git', schemaVersion: 1, provider: 'local_git', repositoryId, ownerAlias, ownerMarker,
  };
  if (!Value.Check(LocalManifest, manifest)) throw new ApiFailure('INVALID_REQUEST');
  return [jsonEntry('manifest.json', manifest), jsonEntry('local/counters.json', { nextIssue: 1, nextPull: 1 })];
}

export async function readRecord<S extends TSchema>(repo: GitRoot, head: string, path: string, schema: S): Promise<Static<S>> {
  checkRepository(repo);
  if (!objectId.test(head)) throw new ApiFailure('INVALID_REQUEST');
  const bytes = await gitBytes(repo.root, ['cat-file', 'blob', `${head}:${assertLocalPath(path)}`], {
    limit: RUN_SNAPSHOT_MAX_BYTES,
  });
  return decodeRecord(bytes, schema);
}

export function decodeRecord<S extends TSchema>(bytes: Buffer, schema: S): Static<S> {
  let value: unknown;
  try {
    value = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    if (error instanceof SyntaxError) throw new ApiFailure('LOCAL_GIT_DRIFT');
    throw error;
  }
  if (!Value.Check(schema, value)) throw new ApiFailure('LOCAL_GIT_DRIFT');
  return value;
}

export async function trackerPaths(repo: GitRoot, head: string): Promise<Map<string, string>> {
  checkRepository(repo);
  if (!objectId.test(head)) throw new ApiFailure('INVALID_REQUEST');
  const tree = await gitText(repo.root, ['ls-tree', '-rz', head]);
  const paths = new Map<string, string>();
  for (const row of tree.split('\0')) {
    if (!row) continue;
    const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/.exec(row);
    if (!match || !match[1] || !match[2] || paths.has(match[2])) throw new ApiFailure('LOCAL_GIT_DRIFT');
    try {
      paths.set(assertLocalPath(match[2]), match[1]);
    } catch (error) {
      if (error instanceof TypeError) throw new ApiFailure('LOCAL_GIT_DRIFT');
      throw error;
    }
  }
  return paths;
}

export interface TrackerView {
  readonly paths: ReadonlyMap<string, string>;
  bytes(names: readonly string[]): Promise<Buffer[]>;
}

/** Reuse only the validated tree at this commit, never live branch or authorization state. */
export async function openTrackerView(repo: GitRoot, head: string): Promise<TrackerView> {
  const paths = await trackerPaths(repo, head);
  return {
    paths,
    async bytes(names) {
      const ids = names.map(name => {
        const id = paths.get(name);
        if (!id) throw new ApiFailure('LOCAL_GIT_DRIFT');
        return id;
      });
      return readBlobGroup(repo, ids);
    },
  };
}

export async function* trackerEntries(view: TrackerView, paths: readonly string[]) {
  for (let i = 0; i < paths.length; i += 4) {
    const group = paths.slice(i, i + 4);
    const bytes = await view.bytes(group);
    for (const [index, path] of group.entries()) yield { path, bytes: bytes[index]! };
  }
}

export async function listRecords<S extends TSchema>(view: TrackerView, prefix: string, schema: S) {
  const paths = [...view.paths.keys()].filter((path) => path.startsWith(prefix));
  const records: Static<S>[] = [];
  for await (const { bytes } of trackerEntries(view, paths)) records.push(decodeRecord(bytes, schema));
  return records;
}

async function prepareCommit(repo: GitRoot, old: string | null, paths: ReadonlyMap<string, string>,
  entries: readonly LocalEntry[], marker: string) {
  checkRepository(repo);
  const directory = await mkdtemp(join(tmpdir(), 'factory-tracker-'));
  const index = join(directory, 'index');
  try {
    if (old) await gitText(repo.root, ['read-tree', old], { index });
    const rows: string[] = [];
    const seen = new Set<string>();
    for (const { path, bytes } of entries) {
      assertLocalPath(path);
      const image = path.startsWith('attachments/') || path.startsWith('jobs/');
      if (seen.has(path) || bytes.length > (image ? ATTACHMENT_MAX_BYTES : RUN_SNAPSHOT_MAX_BYTES)) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      seen.add(path);
      const sha = await gitText(repo.root, ['hash-object', '-w', '--stdin'], { input: bytes });
      if (paths.get(path) === sha) continue;
      if (paths.has(path) && (image || /^(manifest\.json|history\/|comments\/)/.test(path))) {
        throw new ApiFailure('LOCAL_GIT_DRIFT');
      }
      rows.push(`100644 ${sha}\t${path}\0`);
    }
    if (!rows.length && old) return old;
    await gitText(repo.root, ['update-index', '-z', '--index-info'], { index, input: rows.join('') });
    const tree = await gitText(repo.root, ['write-tree'], { index });
    return await gitText(repo.root, ['commit-tree', tree, ...(old ? ['-p', old] : []), '-m',
      `Update Software Factory records\n\nFactory-Operation: ${marker}`]);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** A SQLite intent and a conditional Git ref update form one replayable local tracker operation. */
export function createTracker(
  db: SQLite.Database, target: LocalTarget, effects = createArtifactEffectStore(db), onConfirmed?: (head: string) => void,
) {
  const store = createLocalGitStore(db);
  const { ownerId, repositoryId, generation, artifactBranch, connectionId } = target;
  const readHead = () => branchHead(target, artifactBranch);
  async function readTracker(head: string | TrackerView) {
    let manifest: LocalManifest, counters: LocalCounters;
    if (typeof head === 'string') {
      [manifest, counters] = await Promise.all([
        readRecord(target, head, 'manifest.json', LocalManifest),
        readRecord(target, head, 'local/counters.json', LocalCounters),
      ]);
    } else {
      const bytes = await head.bytes(['manifest.json', 'local/counters.json']);
      manifest = decodeRecord(bytes[0]!, LocalManifest);
      counters = decodeRecord(bytes[1]!, LocalCounters);
    }
    if (manifest.repositoryId !== repositoryId || `software-factory-artifacts-${manifest.ownerAlias}` !== artifactBranch) {
      throw new ApiFailure('LOCAL_GIT_DRIFT');
    }
    return { manifest, counters };
  }

  function bound() {
    const binding = store.binding(ownerId, connectionId);
    if (!binding || binding.generation !== generation || binding.identity !== target.identity ||
      binding.repositoryId !== repositoryId || binding.artifactBranch !== artifactBranch) {
      throw new ApiFailure('LOCAL_GIT_CHANGED');
    }
    return binding;
  }

  async function currentHead() {
    const head = await readHead();
    if (!head || head !== bound().head) throw new ApiFailure('LOCAL_GIT_DRIFT');
    return head;
  }

  function settledReceipt(requestId: string) {
    const op = store.operation(ownerId, requestId);
    if (!op || op.repositoryId !== repositoryId || op.generation !== generation || op.state === 'prepared') return;
    if (op.state === 'failed') return { state: op.state } as const;
    const receipt: Receipt = JSON.parse(op.result);
    return { state: op.state, value: receipt.value } as const;
  }

  function release(op: LocalOperation, { batch }: Receipt) {
    db.transaction(() => {
      if (store.fail(op).changes && batch) effects.revertAttachmentBatchPublish(ownerId, connectionId, batch.id);
    }).immediate();
  }

  async function settle(op: LocalOperation) {
    const result: Receipt = JSON.parse(op.result);
    if (op.state !== 'confirmed') {
      if (op.state !== 'prepared') throw new ApiFailure('LOCAL_GIT_DRIFT');
      const current = await readHead();
      if (op.oldHead !== null && bound().head !== op.oldHead) throw new ApiFailure('LOCAL_GIT_CHANGED');
      if (current !== op.intendedHead) {
        if (current !== op.oldHead) throw new ApiFailure('LOCAL_GIT_DRIFT');
        try {
          await commitRefs(target, [{ ref: artifactBranch, expected: current, next: op.intendedHead }, ...result.refs]);
        } catch (error) {
          // Occupancy and old-value refusals precede commit, unlike a lost acknowledgement.
          if (error instanceof ApiFailure && (error.code === 'LOCAL_GIT_CHECKED_OUT' || error.code === 'LOCAL_GIT_DRIFT')) {
            release(op, result);
          }
          throw error;
        }
        if (await readHead() !== op.intendedHead) throw new ApiFailure('LOCAL_GIT_DRIFT');
      }
      for (const { ref, next } of result.refs) {
        if (!next) continue;
        const actual = await branchHead(target, ref);
        if (!actual || (actual !== next && !await isAncestor(target, next, actual))) throw new ApiFailure('LOCAL_GIT_DRIFT');
      }
      db.transaction(() => {
        store.confirm(op);
        if (result.batch) effects.completeAttachmentBatchPublish(ownerId, connectionId, result.batch.id, result.batch.issueUrl);
        onConfirmed?.(op.intendedHead);
      }).immediate();
    }
    return { head: op.intendedHead, value: result.value };
  }

  function mutate(requestId: string, command: unknown, build: (old: string | null, paths: LoadPaths) => Promise<TrackerMutation>,
    expected?: string | null) {
    return serialized(target.identity, async () => {
      checkRepository(target);
      await checkLocalConfig(target.root, 'source');
      const fingerprint = sha256Hex(JSON.stringify([repositoryId, generation, command]));
      const prior = store.operation(ownerId, requestId);
      if (prior) {
        if (prior.fingerprint !== fingerprint) throw new ApiFailure('REQUEST_ID_REUSED');
        if (prior.state !== 'failed') return settle(prior);
      }
      if (store.pending(ownerId, repositoryId)) throw new ApiFailure('ARTIFACT_BRANCH_NEEDS_RECOVERY');
      const old = await readHead();
      if (expected !== undefined && old !== expected) throw new ApiFailure('LOCAL_GIT_DRIFT');
      if (expected !== null && (!old || old !== bound().head)) throw new ApiFailure('LOCAL_GIT_DRIFT');
      // Preparation and the builder inspect the same immutable tree. Publication still checks live refs.
      let tree: Promise<ReadonlyMap<string, string>> | undefined;
      const paths: LoadPaths = () => tree ??= old ? trackerPaths(target, old) : Promise.resolve(new Map());
      const { entries, value, refs = [], batch, onPrepared } = await build(old, paths);
      const intendedHead = await prepareCommit(target, old, await paths(), entries, sha256Hex(requestId));
      const op: LocalOperation = { ownerId, requestId, repositoryId, generation, fingerprint, oldHead: old,
        intendedHead, result: JSON.stringify({ value, refs, batch }), state: 'prepared' };
      // Commit the caller's dispatch state with the operation, before any ref can move.
      db.transaction(() => {
        if (old !== null && bound().head !== old) throw new ApiFailure('LOCAL_GIT_CHANGED');
        if (batch && !effects.beginAttachmentBatchPublish(ownerId, connectionId, batch.id)) {
          throw new ApiFailure('ATTACHMENT_CONFLICT');
        }
        store.prepare(op);
        onPrepared?.();
      }).immediate();
      try {
        return await settle(op);
      } catch (error) {
        if (onPrepared && error instanceof ApiFailure && store.operation(ownerId, requestId)?.state === 'failed') {
          error.effectFailed = true;
        }
        throw error;
      }
    });
  }

  return {
    currentHead, readTracker, settledReceipt,
    async recordCommits(head: string, path: string, filters: readonly string[]) {
      checkRepository(target);
      if (!objectId.test(head)) throw new ApiFailure('INVALID_REQUEST');
      const matches = await gitText(target.root, ['log', '--format=%H', '--no-renames', '--no-ext-diff',
        '--no-textconv', '--no-show-signature', ...filters, head, '--', assertLocalPath(path)]);
      return matches.split('\n').filter(Boolean);
    },
    confirmedValue(requestId: string) {
      const receipt = settledReceipt(requestId);
      return receipt?.state === 'confirmed' ? receipt.value : undefined;
    },
    reconcile() {
      return serialized(target.identity, async () => {
        const id = store.pending(ownerId, repositoryId);
        const op = id && store.operation(ownerId, id);
        if (!op || op.generation !== generation) return;
        const current = await readHead();
        if (current === op.intendedHead) {
          await settle(op);
        } else if (current === op.oldHead && bound().head === op.oldHead) {
          const receipt: Receipt = JSON.parse(op.result);
          for (const { ref, expected, next } of receipt.refs) {
            if (next && await branchHead(target, ref) !== expected) throw new ApiFailure('LOCAL_GIT_DRIFT');
          }
          release(op, receipt);
        } else throw new ApiFailure('LOCAL_GIT_DRIFT');
      });
    },
    write(requestId: string, command: unknown, build: (head: string, paths: LoadPaths) => Promise<TrackerMutation>) {
      return mutate(requestId, command, async (old, paths) => {
        if (!old) throw new ApiFailure('LOCAL_GIT_DRIFT');
        return build(old, paths);
      });
    },
    async publish(expected: string | null, requestId: string, entries: readonly LocalEntry[], refs: readonly RefChange[] = []) {
      const hashes = entries.map(({ path, bytes }) => [path, createHash('sha256').update(bytes).digest('hex')]);
      return (await mutate(requestId, [hashes, refs], async () => ({ entries, value: '', refs }), expected)).head;
    },
  };
}

export type LocalTracker = ReturnType<typeof createTracker>;
