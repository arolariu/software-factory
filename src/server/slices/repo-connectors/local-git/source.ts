import { isUtf8 } from 'node:buffer';
import type { RunPullFileDto } from '../../../../shared/slices/runs/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { sha256Hex } from '../../../core/security/digest.js';
import {
  DOC_HEADING_MAX_LENGTH, DOC_MAX_DEPTH, DOC_MAX_EXCERPT_CHARACTERS, DOC_MAX_FILE_BYTES, DOC_MAX_FILES,
  DOC_MAX_TOTAL_BYTES, DOC_MAX_TREE_ENTRIES, type RepositoryDocumentationEntry,
} from '../../repositories/module.js';
import {
  isSafeRepoRelativePath, MAX_PULL_FILE_PREVIEW_BYTES, previewBytes, reviewedFile,
} from '../../runs/module.js';
import type { FileScan, PullFile, PullInfo } from '../../runs/types.js';
import { gitBytes, gitText, LocalGitFailure } from './git.js';
import { branchHead, isAncestor, objectId } from './refs.js';
import { checkRepository } from './repository.js';
import type { LocalBinding } from './store.js';

function validatePath(path: string) {
  if (!isSafeRepoRelativePath(path) || path.split('/').some((part) => !part || part.toLowerCase() === '.git')) {
    throw new ApiFailure('INVALID_REQUEST');
  }
}

export function parseTree(line: string) {
  const match = /^100(?:644|755) blob ([a-f0-9]{40}) +(\d+)\t(.+)$/.exec(line);
  if (!match?.[1] || !match[3]) return null;
  return { sha: match[1], size: Number(match[2]), path: match[3] };
}

/** Source reads are by immutable object ID. Never read through the owner's working tree. */
export function createLocalSource(binding: LocalBinding) {
  const { root } = binding;
  function check(...shas: string[]) {
    checkRepository(binding);
    if (!shas.every((sha) => objectId.test(sha))) throw new ApiFailure('INVALID_REQUEST');
  }
  async function read(path: string, sha: string): Promise<RunPullFileDto['source']> {
    check(sha);
    validatePath(path);
    const raw = await gitText(root, ['--literal-pathspecs', 'ls-tree', '-lz', sha, '--', path]);
    if (!raw) return { state: 'removed' };
    const entry = parseTree(raw.slice(0, -1));
    if (!entry || entry.path !== path) return { state: 'unavailable' };
    if (entry.size > MAX_PULL_FILE_PREVIEW_BYTES) return { state: 'too_large' };
    return previewBytes(await gitBytes(root, ['cat-file', 'blob', entry.sha], { limit: MAX_PULL_FILE_PREVIEW_BYTES }));
  }
  async function compare(base: string, head: string) {
    check(base, head);
    const raw = await gitBytes(root, ['diff', '--no-ext-diff', '--no-textconv', '--name-status', '-z', '-M', base, head, '--']);
    if (!isUtf8(raw)) return { files: [], complete: false };
    const fields = raw.toString().split('\0');
    const files: PullFile[] = [];
    for (let i = 0; i < fields.length - 1;) {
      const kind = fields[i++]!;
      const previousPath = /^[RC]/.test(kind) ? fields[i++] : null;
      const path = fields[i++];
      if (!kind || !path || previousPath === undefined) return { files, complete: false };
      validatePath(path);
      if (previousPath !== null) validatePath(previousPath);
      files.push({ path, previousPath });
    }
    return { files, complete: true };
  }
  async function current(pull: PullInfo) {
    if (pull.headRepoId !== binding.repositoryId || pull.baseRef !== binding.targetBranch || !pull.baseSha) {
      throw new ApiFailure('SNAPSHOT_CHANGED');
    }
    const target = await branchHead(binding, pull.baseRef);
    if (pull.merged) {
      if (target && pull.mergeCommitSha && await isAncestor(binding, pull.headSha, pull.mergeCommitSha) &&
        await isAncestor(binding, pull.mergeCommitSha, target)) return;
      throw new ApiFailure('SNAPSHOT_CHANGED');
    }
    if (target !== pull.baseSha || await branchHead(binding, pull.headRef) !== pull.headSha) {
      throw new ApiFailure('SNAPSHOT_CHANGED');
    }
  }
  async function previewPullFile(pull: PullInfo, fileId: string): Promise<RunPullFileDto> {
    await current(pull);
    if (!pull.baseSha) throw new ApiFailure('SNAPSHOT_CHANGED');
    const listing = await compare(pull.baseSha, pull.headSha);
    if (!listing.complete) throw new ApiFailure('ACCESS_UNVERIFIED');
    const file = reviewedFile(pull, listing.files, fileId);
    const source = await read(file.path, pull.headSha);
    const patch = await gitBytes(root, ['--literal-pathspecs', 'diff', '--no-ext-diff', '--no-textconv',
      '-M', pull.baseSha, pull.headSha, '--', ...(file.previousPath ? [file.previousPath] : []), file.path]);
    await current(pull);
    return { fileId, headSha: pull.headSha, source, diff: previewBytes(patch) };
  }

  async function documentation(sha: string, signal?: AbortSignal): Promise<RepositoryDocumentationEntry[]> {
    check(sha);
    const options = signal ? { signal } : {};
    const tree = await gitText(root, ['ls-tree', '-rlz', sha, '--', 'docs', 'adr', 'adrs'], options);
    const entries: RepositoryDocumentationEntry[] = [];
    let total = 0;
    for (const line of tree.split('\0').slice(0, DOC_MAX_TREE_ENTRIES)) {
      const item = parseTree(line);
      if (!item || !/\.md$/i.test(item.path) || item.size > DOC_MAX_FILE_BYTES) continue;
      const depth = item.path.split('/').length - 1;
      if (depth > DOC_MAX_DEPTH || !isSafeRepoRelativePath(item.path)) continue;
      if (total + item.size > DOC_MAX_TOTAL_BYTES || entries.length === DOC_MAX_FILES) break;
      total += item.size;
      const bytes = await gitBytes(root, ['cat-file', 'blob', item.sha], { ...options, limit: DOC_MAX_FILE_BYTES });
      if (!isUtf8(bytes) || bytes.includes(0)) continue;
      const text = bytes.toString().trim();
      if (!text) continue;
      entries.push({ path: item.path, kind: /(?:^|\/)adrs?\//i.test(item.path) ? 'adr' : 'docs', depth,
        title: /^#+\s+(.+)$/m.exec(text)?.[1]?.slice(0, DOC_HEADING_MAX_LENGTH) ?? null,
        excerpt: text.slice(0, DOC_MAX_EXCERPT_CHARACTERS), fingerprint: sha256Hex(text) });
    }
    return entries;
  }
  return {
    compare, previewPullFile, documentation,
    async fileAt(path: string, sha: string) {
      const result = await read(path, sha);
      return result.state === 'text' ? result.text : null;
    },
    async fileForScan(path: string, sha: string): Promise<FileScan> {
      const result = await read(path, sha);
      if (result.state === 'text') return { status: 'text', text: result.text };
      return { status: result.state === 'removed' ? 'missing' : 'unavailable' };
    },
    async hasCommit(sha: string) {
      check(sha);
      try {
        return (await gitText(root, ['cat-file', '-t', sha])) === 'commit';
      } catch (error) {
        if (error instanceof LocalGitFailure && error.exitCode === 128) return false;
        throw error;
      }
    },
    async branch(ref: string) {
      const sha = await branchHead(binding, ref);
      return sha ? { sha } : null;
    },
    async compareAncestry(base: string, head: string) {
      check(base, head);
      if (base === head) return 'identical' as const;
      if (await isAncestor(binding, base, head)) return 'ahead' as const;
      if (await isAncestor(binding, head, base)) return 'behind' as const;
      return 'diverged' as const;
    },
  };
}
