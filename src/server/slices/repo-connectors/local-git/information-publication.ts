import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INFORMATION_BRANCH } from '../../../../shared/slices/repository-information/manifest.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { listTree, readInformation } from '../github-objects.js';
import { gitText } from './git.js';
import { branchHead, commitRefs, objectId } from './refs.js';
import type { LocalBinding } from './store.js';

function checkPath(path: string) {
  if (!/^(?:(?:manifest|schema)|records\/\d{4})\.json$/u.test(path)) throw new ApiFailure('LOCAL_GIT_DRIFT');
}

async function hashChanges(binding: LocalBinding, dir: string, changed: readonly string[], verifyBinding: () => void) {
  if (!changed.length) return [];
  // Feed generated names only. --no-filters keeps repository attributes and checkout conversion out of the JSON.
  const paths = changed.map((_, i) => join(dir, String(i)));
  for (let i = 0; i < paths.length; i += 32) {
    await Promise.all(paths.slice(i, i + 32).map((path, j) => writeFile(path, changed[i + j]!, { flag: 'wx', mode: 0o600 })));
  }
  const input = paths.map(path => `${JSON.stringify(path)}\n`).join('');
  verifyBinding();
  const blobs = (await gitText(binding.root, ['hash-object', '-w', '--no-filters', '--stdin-paths'], { input })).split('\n');
  if (blobs.length !== paths.length || blobs.some(blob => !objectId.test(blob))) throw new ApiFailure('LOCAL_GIT_DRIFT');
  return blobs;
}

async function prepare(binding: LocalBinding, parent: string | null, files: ReadonlyMap<string, string>, message: string,
  previous: ReadonlyMap<string, string> | undefined, verifyBinding: () => void) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-information-'));
  const index = join(dir, 'index');
  try {
    const prior = parent && previous ? await listTree(binding.root, parent, AbortSignal.timeout(60_000), true, binding.bare) : [];
    const reusable = new Map(prior.map(({ path, blob }) => [path, blob]));
    const changed: string[] = [];
    const entries = [...files].map(([path, text]) => {
      checkPath(path);
      const blob = previous?.get(path) === text ? reusable.get(path) : undefined;
      if (!blob) changed.push(text);
      return { path, blob };
    });
    verifyBinding();
    const blobs = await hashChanges(binding, dir, changed, verifyBinding);
    let next = 0;
    const rows = entries.map(({ path, blob }) => `100644 ${blob ?? blobs[next++]!}\t${path}\0`);
    verifyBinding();
    await gitText(binding.root, ['update-index', '-z', '--index-info'], { index, input: rows.join('') });
    verifyBinding();
    const tree = await gitText(binding.root, ['write-tree'], { index });
    verifyBinding();
    return await gitText(binding.root, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message]);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 });
  }
}

export function informationPublication(binding: LocalBinding, verifyBinding: () => void) {
  function check(oid: string) {
    verifyBinding();
    if (!objectId.test(oid)) throw new ApiFailure('INVALID_REQUEST');
  }
  return {
    async head() {
      verifyBinding();
      const head = await branchHead(binding, INFORMATION_BRANCH);
      verifyBinding();
      return head;
    },
    async commit(oid: string) {
      check(oid);
      const [author, parents, message] = (await gitText(binding.root,
        ['show', '-s', '--format=%an%x00%P%x00%B', oid], { limit: 8192 })).split('\0');
      verifyBinding();
      if (!author || !message) throw new ApiFailure('LOCAL_GIT_DRIFT');
      return { author, parents: parents ? parents.split(' ') : [], message: message.trimEnd() };
    },
    async readTree(oid: string, signal?: AbortSignal) {
      check(oid);
      const timeout = AbortSignal.timeout(60_000);
      const files = await readInformation(binding.root, oid, signal ? AbortSignal.any([signal, timeout]) : timeout, binding.bare);
      verifyBinding();
      return files;
    },
    async write(parent: string | null, source: string, files: ReadonlyMap<string, string>, message: string,
      previous?: ReadonlyMap<string, string>, dispatch?: () => void) {
      check(source);
      if (parent) check(parent);
      const next = await prepare(binding, parent, files, message, previous, verifyBinding);
      verifyBinding();
      await commitRefs(binding, [
        { ref: INFORMATION_BRANCH, expected: parent, next },
        { ref: binding.targetBranch, expected: source },
      ], () => {
        verifyBinding();
        dispatch?.();
      });
      return next;
    },
  };
}
