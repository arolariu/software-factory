import Value from 'typebox/value';
import {
  BRAINSTORM_CONTEXT_LIMIT, BRAINSTORM_EXPLANATION_LIMIT, BRAINSTORM_SLOTS,
} from '../../../../shared/slices/issues/constants.js';
import { classifyDraftFailure } from '../../../../shared/slices/issues/draft.js';
import { DraftedIssueResponse, type DraftedIssueDto } from '../../../../shared/slices/issues/schemas.js';
import { raceWithAbort } from '../../../core/copilot/runtime.js';
import { ApiFailure, type ProblemCode } from '../../../core/http/problems.js';
import { DRAFT_PROBLEM_CODES } from '../constants.js';
import type { DraftContext } from '../types.js';
import { InvalidPeerReply, type PeerReply, type PeerRequest } from './peer.js';
import { forEachPeer, type PeerLease } from './pool.js';
import type { BoardBinding, BoardChange, BrainstormStore, RoundKey } from './store.js';

interface DiscussionInput {
  id: string;
  store: BrainstormStore;
  binding: BoardBinding;
  lease: PeerLease;
  context: DraftContext;
  checkAccess(): void;
  prepareCandidate(draft: DraftedIssueDto): DraftedIssueDto;
}

export function discussionProblem(error: unknown): ProblemCode {
  return error instanceof ApiFailure ? error.code : DRAFT_PROBLEM_CODES[classifyDraftFailure(error)];
}

function roundContext({ store, binding, id, context }: DiscussionInput, key: RoundKey) {
  type Post = PeerRequest['posts'][number];
  const required: Post[] = [];
  const objections = new Map<number, Post>();
  const recent: Post[] = [];
  let omitted = false;
  let cursor = 0;
  let page;
  do {
    page = store.read(binding, id, cursor);
    for (const { at: _at, ...post } of page.posts) {
      if (post.kind === 'idea') continue; // Already supplied by the seed.
      if (post.kind === 'guidance' || post.round === key.round) required.push(post);
      else if (post.kind === 'object') objections.set(post.peer!, post);
      else {
        if (post.kind === 'agree') objections.delete(post.peer!);
        recent.push(post);
        if (recent.length > 30) { recent.shift(); omitted = true; }
      }
    }
    cursor = page.nextCursor ?? 0;
  } while (cursor);
  required.push(...objections.values());
  let length = JSON.stringify(required).length;
  // Extra peers may need both a current proposal and an unresolved objection.
  // Never use that reserve to pad the prompt with older, optional posts.
  const reserve = Math.max(0, page.roster.length - BRAINSTORM_SLOTS) * BRAINSTORM_EXPLANATION_LIMIT;
  if (length > BRAINSTORM_CONTEXT_LIMIT + reserve) throw new ApiFailure('BRAINSTORM_CONTEXT_FULL');
  for (const post of recent.reverse()) {
    length += JSON.stringify(post).length + Number(required.length > 0);
    if (length > BRAINSTORM_CONTEXT_LIMIT) { omitted = true; break; }
    required.push(post);
  }
  return { context, current: page.current, round: key.round, omitted, posts: required.sort((a, b) => a.sequence - b.sequence) };
}

async function runRound(input: DiscussionInput, key: RoundKey, signal: AbortSignal) {
  const { store, lease, checkAccess } = input;
  const acceptedChange = (peer: number, request: PeerRequest, reply: PeerReply): BoardChange => {
    if (reply.stage !== request.stage) throw new ApiFailure('DRAFT_INVALID_RESPONSE');
    const { credits } = reply;
    switch (reply.stage) {
      case 'contribute':
        return { kind: 'proposal', peer, text: reply.text, credits };
      case 'revise': {
        const draft = input.prepareCandidate(reply.draft);
        if (!Value.Check(DraftedIssueResponse, draft)) throw new ApiFailure('DRAFT_INVALID_RESPONSE');
        return { kind: 'candidate', peer, draft, summary: reply.summary, credits };
      }
      case 'review':
        return {
          kind: 'vote', peer, version: request.current!.version, credits,
          verdict: reply.verdict, explanation: reply.explanation,
        };
    }
  };
  const ask = async (peer: number, request: PeerRequest) => {
    signal.throwIfAborted();
    checkAccess();
    let credits: number | null = null;
    let change: BoardChange;
    try {
      const reply = await raceWithAbort(lease.peers[peer - 1]!.ask(request, signal), signal);
      credits = reply.credits;
      signal.throwIfAborted();
      checkAccess();
      change = acceptedChange(peer, request, reply);
    } catch (error) {
      if (error instanceof InvalidPeerReply) credits = error.credits;
      store.record(key, { kind: 'usage', peer, credits });
      throw error;
    }
    if (!store.record(key, change)) store.record(key, { kind: 'usage', peer, credits });
  };
  const all = (stage: 'contribute' | 'review') => {
    const request = { ...roundContext(input, key), stage };
    return forEachPeer(lease.peers.length, i => ask(i + 1, request));
  };
  await all('contribute');
  const writer = (key.round - 1) % lease.peers.length + 1;
  await ask(writer, { ...roundContext(input, key), stage: 'revise' });
  await all('review');
}

export async function runDiscussion(input: DiscussionInput, signal: AbortSignal): Promise<void> {
  const { id, binding, store, lease } = input;
  try {
    while (true) {
      const key = store.beginRound(binding, id);
      if (!key) return;
      const turn = new AbortController();
      const extraGroups = Math.ceil(lease.peers.length / BRAINSTORM_SLOTS) - 1;
      const timer = setTimeout(() => turn.abort(new ApiFailure('DRAFT_TIMEOUT')), 180_000 + extraGroups * 90_000);
      let redirected = false;
      const unsubscribe = store.subscribe(id, (notice, guidanceSequence) => {
        redirected = guidanceSequence !== key.guidanceSequence;
        if (redirected || notice.state === 'paused' || notice.state === 'archived') turn.abort();
      });
      try {
        if (lease.peers.length !== store.read(binding, id).roster.length) throw new ApiFailure('BRAINSTORM_BUSY');
        await runRound(input, key, AbortSignal.any([signal, turn.signal]));
      } catch (error) {
        if (!redirected || signal.aborted) {
          store.record(key, { kind: 'pause', problem: discussionProblem(error) });
          return;
        }
      } finally {
        clearTimeout(timer);
        unsubscribe();
        turn.abort();
      }
    }
  } finally {
    await lease.release();
  }
}
