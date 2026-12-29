import { createHmac, timingSafeEqual } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import Type from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../../shared/core/schemas.js';
import { VerifiedSource, type VerifiedSourceDto } from '../../../shared/slices/repo-connectors/schemas.js';
import { logEvent } from '../../core/telemetry/logger.js';
import { checkCache } from './github-storage.js';
import { bareText } from './local-git/git.js';
import { branchRef } from './local-git/refs.js';

const record = strictObject({ source: VerifiedSource, tag: Type.String({ pattern: '^[a-f0-9]{64}$' }) });
const filename = 'factory-verified';
const retained = (source: VerifiedSourceDto) => `refs/factory/${source.sha}`;

interface SnapshotBinding { dir: string; generation: number }

// The directory name binds the owner, connection, GitHub ID, principal and URL. A ref alone is not authority.
function tag(key: Uint8Array, { dir, generation }: SnapshotBinding, { branch, sha, verifiedAt }: VerifiedSourceDto) {
  return createHmac('sha256', key).update('factory.github-cache.v1\0')
    .update(JSON.stringify([basename(dir), generation, branch, sha, verifiedAt])).digest();
}

function regular(path: string) {
  const file = lstatSync(path, { throwIfNoEntry: false });
  if (file && (!file.isFile() || file.nlink !== 1)) throw new Error('UNSAFE_CACHE');
  return file;
}

async function verifyCommit(dir: string, ref: string, sha: string, signal: AbortSignal) {
  const row = await bareText(dir, ['for-each-ref', '--format=%(refname)%09%(objectname)%09%(objecttype)%09%(symref)', ref], { signal });
  if (row !== `${ref}\t${sha}\tcommit\t`) throw new Error('SOURCE_CHANGED');
}

export async function readSnapshot(binding: SnapshotBinding, key: Uint8Array, signal: AbortSignal) {
  const { dir } = binding;
  checkCache(dir);
  const path = join(dir, filename);
  const file = regular(path);
  if (!file) return;
  if (file.size > 4096) throw new Error('INVALID_SNAPSHOT');
  const data: unknown = JSON.parse(readFileSync(path, 'utf8'));
  if (!Value.Check(record, data) || !timingSafeEqual(tag(key, binding, data.source), Buffer.from(data.tag, 'hex'))) {
    throw new Error('INVALID_SNAPSHOT');
  }
  await verifyCommit(dir, retained(data.source), data.source.sha, signal);
  // openCache has hashed every object this refresh, and seeding re-hashes what it copies; prove only reachability.
  await bareText(dir, ['fsck', '--connectivity-only', '--no-dangling', '--no-progress', data.source.sha], { signal });
  return data.source;
}

async function prune(dir: string, keep: string) {
  const refs = await bareText(dir, ['for-each-ref', '--format=%(refname)', 'refs/factory']);
  for (const ref of refs.split('\n')) {
    if (ref !== keep && /^refs\/factory\/[0-9a-f]{40}$/u.test(ref)) {
      await bareText(dir, ['update-ref', '--no-deref', '-d', ref]);
    }
  }
}

export async function publishSnapshot(binding: SnapshotBinding, key: Uint8Array, source: VerifiedSourceDto,
  signal: AbortSignal, guard: () => void) {
  if (!Value.Check(VerifiedSource, source)) throw new Error('SOURCE_CHANGED');
  const { dir } = binding;
  checkCache(dir);
  await verifyCommit(dir, branchRef(source.branch), source.sha, signal);
  const ref = retained(source);
  await bareText(dir, ['update-ref', '--no-deref', ref, source.sha], { signal });
  const path = join(dir, filename);
  const temp = `${path}.tmp`;
  regular(path);
  if (regular(temp)) unlinkSync(temp);
  const data = JSON.stringify({ source, tag: tag(key, binding, source).toString('hex') });
  writeFileSync(temp, data, { flag: 'wx', mode: 0o600, flush: true });
  // No await between validating the generation and publishing the record. Keep the old ref until then.
  signal.throwIfAborted();
  guard();
  renameSync(temp, path);
  await prune(dir, ref).catch(error => logEvent('warn', 'CACHE_REF_CLEANUP_FAILED', {}, error));
}
