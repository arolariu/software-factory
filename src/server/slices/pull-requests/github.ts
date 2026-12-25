import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import type { PullCommandDto, PullRecheckDto, PullReviewDto } from '../../../shared/slices/pull-requests/schemas.js';
import { ApiFailure } from '../../core/http/problems.js';
import { createGitHubRest, payload } from '../../core/provider/github-rest.js';
import { sha256Hex } from '../../core/security/digest.js';
import { neutralizeGitHubText } from '../../core/security/text-neutralizer.js';
import { createGitHubPort } from '../runs/module.js';
import type { PullEvidence, pullReceipts } from './receipts.js';

export interface HostedAccess {
  owner: string;
  name: string;
  repositoryId: string;
  generation: number;
  subject: string;
  token: string;
  fetcher: typeof fetch;
  controlled(key: number): boolean;
  verify(): void;
}

const text = Type.String({ minLength: 1 });
const graphqlRefusal = Type.Object({
  data: Type.Union([Type.Null(), Type.Object({ markPullRequestReadyForReview: Type.Null() })]),
  errors: Type.Array(Type.Object({ type: Type.Enum(['RATE_LIMITED', 'NOT_FOUND', 'FORBIDDEN']) }), { minItems: 1 }),
});
const identity = Type.Object({ id: Type.Integer({ minimum: 1 }) });
const ref = Type.Object({ ref: text, sha: Type.String({ pattern: '^[a-f0-9]{40}$' }), repo: identity });
const pull = Type.Object({
  number: Type.Integer({ minimum: 1 }), state: Type.Enum(['open', 'closed']), merged: Type.Boolean(),
  head: ref, base: ref, draft: Type.Boolean(), title: text, body: Type.Union([Type.String(), Type.Null()]),
  updated_at: text, changed_files: Type.Integer({ minimum: 0 }),
  merge_commit_sha: Type.Optional(Type.Union([Type.String({ pattern: '^[a-f0-9]{40}$' }), Type.Null()])),
});
type Pull = Static<typeof pull>;
type Update = Exclude<PullCommandDto, { action: 'create' }>;
const file = Type.Object({ filename: text, status: Type.Optional(text), previous_filename: Type.Optional(text),
  patch: Type.Optional(Type.String()), additions: Type.Integer(), deletions: Type.Integer() });

function filePreview(row: Static<typeof file>) {
  const renamed = row.status === 'renamed';
  const path = renamed ? `renamed: ${row.previous_filename ?? 'unknown'} -> ${row.filename}` : row.filename;
  const lines = row.patch?.split('\n') ?? [];
  const complete = !!row.patch && (!renamed || !!row.previous_filename) &&
    lines.filter(s => s.startsWith('+')).length === row.additions &&
    lines.filter(s => s.startsWith('-')).length === row.deletions;
  return { complete, diff: `${path}\n${row.patch ?? 'Patch unavailable'}\n` };
}
const suffix = /\n\n<!-- software-factory:pull:[a-f0-9-]{36} -->\s*$/;
const revision = (pr: Pull) => sha256Hex(JSON.stringify([pr.updated_at, pr.title, pr.body, pr.state, pr.draft,
  pr.merged, pr.head.ref, pr.base.ref]));
const eligible = (source: string, target: string) => source !== target &&
  !/^(?:factory\/|copilot\/|software-factory-artifacts-)/i.test(source);

function content(input: Extract<PullCommandDto, { action: 'create' | 'edit' }>, marker: string) {
  const title = neutralizeGitHubText(input.title.trim());
  const body = neutralizeGitHubText(input.body) + marker;
  if (!title || Array.from(title).length > 256 || Array.from(body).length > 65536) throw new ApiFailure('INVALID_REQUEST');
  return { title, body };
}

function editHash(value: { title: string; body: string }) {
  return sha256Hex(JSON.stringify([value.title, value.body]));
}

function applied(pr: Pull, input: Update | PullEvidence) {
  if (pr.head.sha !== input.head) return false;
  switch (input.action) {
    case 'create': return false;
    case 'edit': {
      const expected = 'edit_hash' in input ? input.edit_hash : editHash(content(input, ''));
      return editHash({ title: pr.title, body: (pr.body ?? '').replace(suffix, '') }) === expected;
    }
    case 'merge': return pr.merged;
    case 'close': return pr.state === 'closed' && !pr.merged;
    case 'reopen': return pr.state === 'open';
    case 'ready': return !pr.draft;
  }
}

function assertReviewed(input: Update, pr: Pull) {
  if (input.head !== pr.head.sha || input.base !== pr.base.sha || input.revision !== revision(pr)) {
    throw new ApiFailure('PULL_HEAD_CHANGED');
  }
  if (pr.merged || (input.action === 'reopen') !== (pr.state === 'closed') ||
    (input.action === 'merge' && pr.draft) || (input.action === 'ready' && !pr.draft)) {
    throw new ApiFailure('ACTION_UNAVAILABLE');
  }
}

export async function githubPulls(access: HostedAccess, receipts: ReturnType<typeof pullReceipts>, user: string, id: string) {
  const { owner, name, generation, repositoryId } = access;
  const path = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`;
  let beforeWrite: (() => Promise<void>) | undefined;
  let refused = false;
  const rest = createGitHubRest({
    token: access.token,
    async beforeWrite() {
      if (!beforeWrite) throw new ApiFailure('ACTION_UNAVAILABLE');
      await beforeWrite();
    },
    async fetcher(url, init) {
      access.verify();
      const response = await access.fetcher(url, init);
      if (init?.method !== 'GET') {
        refused = [401, 403, 404, 405, 409, 410, 422, 429].includes(response.status);
        if (response.ok && typeof url === 'string' && url.endsWith('/graphql')) {
          refused = Value.Check(graphqlRefusal, await response.clone().json());
        }
      }
      return response;
    },
  });
  const github = createGitHubPort({ rest, owner, name, repoId: repositoryId });
  const repo = await github.repository();
  if (repo.id !== repositoryId) throw new ApiFailure('ACCESS_UNVERIFIED');
  const target = repo.defaultBranch;

  async function read(key: string) {
    if (!/^[1-9]\d{0,15}$/.test(key) || !Number.isSafeInteger(Number(key))) throw new ApiFailure('INVALID_REQUEST');
    const pr = payload(pull, (await rest.request('GET', `${path}/pulls/${key}`)).data);
    access.verify();
    if (String(pr.number) !== key || String(pr.head.repo.id) !== repositoryId || String(pr.base.repo.id) !== repositoryId ||
      pr.base.ref !== target || !eligible(pr.head.ref, target) || access.controlled(pr.number)) {
      throw new ApiFailure('ACTION_UNAVAILABLE');
    }
    return pr;
  }

  async function detail(key: string): Promise<PullReviewDto> {
    const pr = await read(key);
    const files = await rest.paginate(`${path}/pulls/${key}/files`, { maxPages: 3 });
    let complete = files.complete && files.items.length === pr.changed_files;
    let diff = '';
    for (const row of payload(Type.Array(file), files.items)) {
      const preview = filePreview(row);
      if (!preview.complete) complete = false;
      if (diff.length + preview.diff.length > 1_048_576) { complete = false; break; }
      diff += preview.diff;
    }
    const after = await read(key);
    if (revision(pr) !== revision(after) || pr.head.sha !== after.head.sha || pr.base.sha !== after.base.sha) {
      throw new ApiFailure('PULL_HEAD_CHANGED');
    }
    return { generation, key, head: pr.head.sha, base: pr.base.sha, source: pr.head.ref, target, revision: revision(pr),
      title: pr.title, body: (pr.body ?? '').replace(suffix, ''), state: pr.merged ? 'merged' : pr.state, draft: pr.draft,
      diff, complete };
  }

  async function recoverCreate(source: string, marker: string) {
    const query = { head: `${owner}:${source}`, base: target, state: 'all' };
    const list = await rest.paginate(`${path}/pulls`, { query, maxPages: 3 });
    if (!list.complete) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
    const rows = payload(Type.Array(Type.Object({ number: Type.Integer(), user: identity,
      body: Type.Union([Type.String(), Type.Null()]) })), list.items);
    const matches = rows.filter(row => String(row.user.id) === access.subject && row.body?.trimEnd().endsWith(marker));
    if (matches.length !== 1) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
    const found = await read(String(matches[0]!.number));
    if (found.head.ref !== source || !found.body?.trimEnd().endsWith(marker)) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
    return String(found.number);
  }

  async function create(input: Extract<PullCommandDto, { action: 'create' }>, marker: string) {
    if (input.target !== target || !eligible(input.source, target)) throw new ApiFailure('ACTION_UNAVAILABLE');
    const query = { head: `${owner}:${input.source}`, base: target, state: 'open' };
    const list = await rest.paginate(`${path}/pulls`, { query, maxPages: 3 });
    if (!list.complete) throw new ApiFailure('ACTION_UNAVAILABLE');
    if (list.items.length) throw new ApiFailure('ACTION_UNAVAILABLE');
    const source = await rest.request('GET', `${path}/branches/${encodeURIComponent(input.source)}`);
    if (payload(Type.Object({ name: text }), source.data).name !== input.source) throw new ApiFailure('PULL_HEAD_CHANGED');
    const body = { ...content(input, `\n\n${marker}`), head: input.source, base: target, draft: input.draft };
    const created = payload(pull, (await rest.request('POST', `${path}/pulls`, { body })).data);
    if (created.head.ref !== input.source || created.base.ref !== target || String(created.head.repo.id) !== repositoryId ||
      String(created.base.repo.id) !== repositoryId) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
    return String(created.number);
  }

  async function verifyMerge(pr: Pull, input: PullEvidence | Update) {
    if (!pr.merged || !pr.merge_commit_sha) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
    const commit = await rest.request('GET', `${path}/commits/${pr.merge_commit_sha}`);
    const { parents } = payload(Type.Object({ parents: Type.Array(Type.Object({ sha: text })) }), commit.data);
    if (parents.length !== 2 || parents[0]?.sha !== input.base || parents[1]?.sha !== input.head) {
      throw new ApiFailure('PULL_WRITE_UNCERTAIN');
    }
  }

  async function verifyDestination(input: PullCommandDto) {
    const current = payload(Type.Object({ id: Type.Integer(), default_branch: text,
      delete_branch_on_merge: Type.Optional(Type.Boolean()) }), (await rest.request('GET', path)).data);
    if (String(current.id) !== repositoryId || current.default_branch !== target) throw new ApiFailure('PULL_HEAD_CHANGED');
    if (input.action === 'merge' && current.delete_branch_on_merge !== false) {
      throw new ApiFailure('PULL_SOURCE_RETENTION_REQUIRED');
    }
    if (input.action !== 'create') assertReviewed(input, await read(input.key));
    access.verify();
  }

  async function recover(input: PullEvidence, marker: string) {
    if (input.action === 'create') return recoverCreate(input.subject.slice('source:'.length), marker);
    const pr = await read(input.subject);
    if (input.action === 'merge') await verifyMerge(pr, input);
    if (!applied(pr, input)) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
    return input.subject;
  }

  async function update(input: Update) {
    const pr = await read(input.key);
    assertReviewed(input, pr);
    if (input.action === 'merge') {
      const review = await detail(input.key);
      if (!review.complete || review.head !== input.head || review.base !== input.base || review.revision !== input.revision) {
        throw new ApiFailure('PULL_HEAD_CHANGED');
      }
      await github.mergePull(pr.number, { method: 'merge', sha: input.head });
    } else if (input.action === 'ready') {
      await github.markReadyForReview(pr.number);
    } else {
      const body = input.action === 'edit' ? content(input, pr.body?.match(suffix)?.[0] ?? '')
        : { state: input.action === 'close' ? 'closed' : 'open' };
      await rest.request('PATCH', `${path}/pulls/${pr.number}`, { body });
    }
    const after = await read(input.key);
    if (input.action === 'merge') await verifyMerge(after, input);
    if (!applied(after, input)) throw new ApiFailure('PULL_WRITE_UNCERTAIN');
    return input.key;
  }

  async function execute(input: PullRecheckDto | PullCommandDto) {
    if (input.generation !== generation) throw new ApiFailure('PULL_HEAD_CHANGED');
    const receipt = receipts(user, id, repositoryId, target, input);
    if (receipt.key) return { key: receipt.key };
    let sent = false;
    receipt.acquire();
    try {
      if (receipt.pending) {
        const key = await recover(receipt.pending, receipt.marker);
        access.verify();
        return receipt.confirm(key);
      }
      if (!('action' in input)) throw new ApiFailure('PULL_NOT_SENT');
      beforeWrite = async () => {
        // GitHub write pacing can delay dispatch after the original review check.
        await verifyDestination(input);
        receipt.dispatch(input.action === 'edit' ? editHash(content(input, '')) : null);
        sent = true;
      };
      const key = input.action === 'create' ? await create(input, receipt.marker) : await update(input);
      access.verify();
      return receipt.confirm(key);
    } catch (error) {
      if (!sent) throw error;
      if (refused) { receipt.refuse(); throw error; }
      throw new ApiFailure('PULL_WRITE_UNCERTAIN');
    } finally {
      receipt.release();
    }
  }

  return {
    detail,
    write: execute,
    recheck: execute,
    async branches() {
      const result = await rest.paginate(`${path}/branches`, { maxPages: 10 });
      const rows = payload(Type.Array(Type.Object({ name: text })), result.items);
      access.verify();
      return { generation, target, sources: rows.map(row => row.name).filter(ref => eligible(ref, target)), complete: result.complete };
    },
  };
}
