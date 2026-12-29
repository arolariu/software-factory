import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { INFORMATION_BRANCH } from '../../../../shared/slices/repository-information/manifest.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { gitBytes, gitText } from './git.js';
import { branchHead, commitRefs, objectId } from './refs.js';
import { checkRepository } from './repository.js';
import type { LocalBinding } from './store.js';

function checkPath(path: string) {
  if (!/^(?:(?:manifest|schema)|records\/\d{4})\.json$/u.test(path)) throw new ApiFailure('LOCAL_GIT_DRIFT');
}

async function prepare(binding: LocalBinding, parent: string | null, files: ReadonlyMap<string, string>, message: string) {
  const dir = await mkdtemp(join(tmpdir(), 'factory-information-'));
  const index = join(dir, 'index');
  try {
    const rows = [];
    for (const [path, input] of files) {
      checkPath(path);
      const blob = await gitText(binding.root, ['hash-object', '-w', '--stdin'], { input });
      rows.push(`100644 ${blob}\t${path}\0`);
    }
    await gitText(binding.root, ['update-index', '-z', '--index-info'], { index, input: rows.join('') });
    const tree = await gitText(binding.root, ['write-tree'], { index });
    return await gitText(binding.root, ['commit-tree', tree, ...(parent ? ['-p', parent] : []), '-m', message]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export function informationPublication(binding: LocalBinding, verifyBinding: () => void) {
  function check(oid: string) {
    checkRepository(binding);
    if (!objectId.test(oid)) throw new ApiFailure('INVALID_REQUEST');
  }
  return {
    head: () => branchHead(binding, INFORMATION_BRANCH),
    async commit(oid: string) {
      check(oid);
      const [author, parents, message] = (await gitText(binding.root,
        ['show', '-s', '--format=%an%x00%P%x00%B', oid], { limit: 8192 })).split('\0');
      if (!author || !message) throw new ApiFailure('LOCAL_GIT_DRIFT');
      return { author, parents: parents ? parents.split(' ') : [], message: message.trimEnd() };
    },
    async readTree(oid: string) {
      check(oid);
      const files = new Map<string, string>();
      const entries = await gitText(binding.root, ['ls-tree', '-rz', oid]);
      let total = 0;
      for (const line of entries.split('\0').filter(Boolean)) {
        const match = /^100644 blob ([a-f0-9]{40})\t(.+)$/u.exec(line);
        if (!match?.[1] || !match[2]) throw new ApiFailure('LOCAL_GIT_DRIFT');
        checkPath(match[2]);
        const bytes = await gitBytes(binding.root, ['cat-file', 'blob', match[1]]);
        total += bytes.length;
        if (total > 66 * 1024 * 1024 || files.has(match[2])) throw new ApiFailure('LOCAL_GIT_DRIFT');
        files.set(match[2], bytes.toString());
      }
      return files;
    },
    async write(parent: string | null, source: string, files: ReadonlyMap<string, string>, message: string,
      _previous?: ReadonlyMap<string, string>, dispatch?: () => void) {
      check(source);
      if (parent) check(parent);
      const next = await prepare(binding, parent, files, message);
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
