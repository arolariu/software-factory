import { isUtf8 } from 'node:buffer';
import Value from 'typebox/value';
import { StandalonePull, TrackerPull } from '../../../../shared/slices/artifacts/local-records.js';
import type { PullCommandDto, PullReviewDto } from '../../../../shared/slices/pull-requests/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { gitBytes, gitText, LocalGitFailure } from './git.js';
import { mergeTree } from './merge.js';
import { assertUnoccupied, branchHead, branchRef, isAncestor } from './refs.js';
import { createLocalSource } from './source.js';
import type { LocalBinding } from './store.js';
import { jsonEntry, listRecords, readRecord, type LocalTracker } from './tracker.js';

const pathFor = (key: string) => `pull-requests/${key}.json`;

function eligible(binding: LocalBinding, ref: string) {
  return ref !== binding.targetBranch && ref !== binding.artifactBranch &&
    !/^(?:factory\/|software-factory-artifacts-)/i.test(ref);
}

export async function validateStandalone(binding: LocalBinding, pr: StandalonePull, path: string, next: number) {
  branchRef(pr.headRef);
  const merged = pr.state === 'merged';
  if (path !== pathFor(pr.key) || Number(pr.key) >= next || !pr.title.trim() || !eligible(binding, pr.headRef) ||
    pr.baseRef !== binding.targetBranch || merged !== !!pr.mergedSha ||
    (merged && pr.draft) || pr.reviewedHead !== (merged ? pr.headSha : null) ||
    pr.reviewedBase !== (merged ? pr.baseSha : null)) throw new ApiFailure('LOCAL_GIT_DRIFT');
  if (pr.mergedSha) await validateMerge(binding, pr, pr.mergedSha);
}

async function validateMerge(binding: LocalBinding, pr: StandalonePull, sha: string) {
  const target = await branchHead(binding, pr.baseRef);
  const parents = await gitText(binding.root, ['rev-list', '--parents', '-1', sha]);
  if (!target || parents !== `${sha} ${pr.baseSha} ${pr.headSha}` ||
    !(await isAncestor(binding, sha, target))) throw new ApiFailure('LOCAL_GIT_DRIFT');
}

async function tips(binding: LocalBinding, source: string) {
  const [headSha, baseSha] = await Promise.all([branchHead(binding, source), branchHead(binding, binding.targetBranch)]);
  if (!headSha || !baseSha) throw new ApiFailure('PULL_HEAD_CHANGED');
  return { headSha, baseSha };
}

async function patch(binding: LocalBinding, pr: StandalonePull) {
  try {
    const bytes = await gitBytes(binding.root, [
      'diff', '--no-ext-diff', '--no-textconv', '--no-color', '--ignore-submodules=none', '--submodule=short',
      `${pr.baseSha}...${pr.headSha}`, '--',
    ], { limit: 1_048_576 });
    if (!isUtf8(bytes)) return { diff: 'Diff contains non-UTF-8 changes.', complete: false };
    const diff = bytes.toString('utf8');
    return { diff, complete: !/^Binary files .* differ$/m.test(diff) };
  } catch (error) {
    if (!(error instanceof LocalGitFailure)) throw error;
    if (error.exceededLimit) return { diff: 'Diff exceeds the 1 MiB preview limit.', complete: false };
    if (error.exitCode === 128) {
      try {
        await gitText(binding.root, ['merge-base', pr.baseSha, pr.headSha]);
      } catch (cause) {
        if (cause instanceof LocalGitFailure && cause.exitCode === 1) {
          return { diff: 'The source and target have no shared history.', complete: false };
        }
        throw cause;
      }
    }
    throw error;
  }
}

async function merge(binding: LocalBinding, pr: StandalonePull) {
  const { headSha, baseSha } = pr;
  if (pr.draft || await isAncestor(binding, headSha, baseSha)) throw new ApiFailure('ACTION_UNAVAILABLE');
  if (!(await patch(binding, pr)).complete) throw new ApiFailure('ACTION_UNAVAILABLE');
  await assertUnoccupied(binding, [pr.baseRef, binding.artifactBranch]);
  const tree = await mergeTree(binding, baseSha, headSha);
  if (!tree) throw new ApiFailure('ACTION_UNAVAILABLE');
  pr.mergedSha = await gitText(binding.root, ['commit-tree', tree, '-p', baseSha, '-p', headSha,
    '-m', `Merge reviewed Software Factory change ${pr.key}`]);
  pr.reviewedHead = headSha;
  pr.reviewedBase = baseSha;
  pr.state = 'merged';
}

async function change(binding: LocalBinding, pr: StandalonePull, input: Exclude<PullCommandDto, { action: 'create' }>) {
  if (input.revision !== String(pr.revision) || pr.state === 'merged') throw new ApiFailure('PULL_HEAD_CHANGED');
  if ((input.action === 'reopen') !== (pr.state === 'closed')) throw new ApiFailure('ACTION_UNAVAILABLE');
  const missingSource = input.action === 'close' && !(await branchHead(binding, pr.headRef));
  if (!missingSource) Object.assign(pr, await tips(binding, pr.headRef));
  if (input.head !== pr.headSha || input.base !== pr.baseSha) throw new ApiFailure('PULL_HEAD_CHANGED');
  pr.revision++;
  switch (input.action) {
    case 'edit': pr.title = input.title.trim(); pr.body = input.body; break;
    case 'ready':
      if (!pr.draft) throw new ApiFailure('ACTION_UNAVAILABLE');
      pr.draft = false;
      break;
    case 'close': pr.state = 'closed'; break;
    case 'reopen': pr.state = 'open'; break;
    case 'merge': await merge(binding, pr); break;
  }
  return { pr, missingSource };
}

export function localStandalone(binding: LocalBinding, tracker: LocalTracker) {
  const { generation, targetBranch: target } = binding;
  async function read(head: string, key: string, next: number) {
    if (!/^[1-9]\d{0,15}$/.test(key) || Number(key) >= next) throw new ApiFailure('NOT_FOUND');
    const pr = await readRecord(binding, head, pathFor(key), TrackerPull);
    if (pr.schemaVersion !== 2) throw new ApiFailure('ACTION_UNAVAILABLE');
    await validateStandalone(binding, pr, pathFor(key), next);
    return pr;
  }

  async function create(input: Extract<PullCommandDto, { action: 'create' }>, key: string): Promise<StandalonePull> {
    if (input.target !== target || !eligible(binding, input.source)) throw new ApiFailure('ACTION_UNAVAILABLE');
    const pins = await tips(binding, input.source);
    return { schemaVersion: 2, kind: 'standalone', key, revision: 1, title: input.title.trim(), body: input.body,
      headRef: input.source, baseRef: target, ...pins, state: 'open', draft: input.draft,
      reviewedHead: null, reviewedBase: null, mergedSha: null };
  }

  async function ensureNew(head: string, pr: StandalonePull) {
    const all = await listRecords(binding, head, 'pull-requests/', TrackerPull);
    if (all.some(p => p.state === 'open' && p.headRef === pr.headRef && p.baseRef === target) ||
      await isAncestor(binding, pr.headSha, pr.baseSha)) throw new ApiFailure('ACTION_UNAVAILABLE');
    await gitText(binding.root, ['merge-base', pr.baseSha, pr.headSha]);
  }

  return {
    async branches() {
      const rows = await gitText(binding.root, ['for-each-ref', '--format=%(refname:strip=2)%00%(symref)', 'refs/heads/']);
      const sources = rows.split('\n').filter(row => row.endsWith('\0')).map(row => row.slice(0, -1))
        .filter(ref => eligible(binding, ref));
      return { generation, target, sources, complete: true };
    },
    async detail(key: string): Promise<PullReviewDto> {
      const head = await tracker.currentHead();
      const pr = await read(head, key, (await tracker.readTracker(head)).counters.nextPull);
      const missing = pr.state !== 'merged' && !(await branchHead(binding, pr.headRef));
      if (pr.state !== 'merged' && !missing) Object.assign(pr, await tips(binding, pr.headRef));
      const preview = missing && !await createLocalSource(binding).hasCommit(pr.headSha)
        ? { diff: 'The deleted source commit is no longer available.', complete: false }
        : await patch(binding, pr);
      return { generation, key, revision: String(pr.revision), title: pr.title, body: pr.body,
        source: pr.headRef, target, head: pr.headSha, base: pr.baseSha, state: pr.state, draft: pr.draft,
        ...preview };
    },
    async write(input: PullCommandDto) {
      if (input.generation !== generation) throw new ApiFailure('LOCAL_GIT_CHANGED');
      const result = await tracker.write(`standalone:${input.requestId}`, input, async head => {
        const { counters } = await tracker.readTracker(head);
        const { pr, missingSource } = input.action === 'create' ? { pr: await create(input, String(counters.nextPull)), missingSource: false }
          : await change(binding, await read(head, input.key, counters.nextPull), input);
        if (!Value.Check(StandalonePull, pr)) throw new ApiFailure('INVALID_REQUEST');
        if (input.action === 'create' || input.action === 'reopen') await ensureNew(head, pr);
        const entries = [jsonEntry(pathFor(pr.key), pr)];
        if (input.action === 'create') entries.push(jsonEntry('local/counters.json', { ...counters, nextPull: counters.nextPull + 1 }));
        if (missingSource) return { entries, value: pr.key, refs: [{ ref: pr.headRef, expected: null }] };
        return { entries, value: pr.key, refs: [
          { ref: pr.headRef, expected: pr.headSha },
          { ref: target, expected: pr.baseSha, ...(pr.mergedSha && { next: pr.mergedSha }) },
        ] };
      });
      return { key: result.value };
    },
  };
}
