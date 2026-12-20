import Value from 'typebox/value';
import type { BrainstormStage } from '../../../../shared/slices/issues/brainstorm.js';
import {
  BRAINSTORM_CONTEXT_LIMIT, BRAINSTORM_EXPLANATION_LIMIT, BRAINSTORM_SLOTS,
} from '../../../../shared/slices/issues/constants.js';
import { classifyDraftFailure } from '../../../../shared/slices/issues/draft.js';
import { DraftedIssueResponse, type DraftedIssueDto } from '../../../../shared/slices/issues/schemas.js';
import { raceWithAbort } from '../../../core/copilot/runtime.js';
import { ApiFailure, type ProblemCode } from '../../../core/http/problems.js';
import { logEvent } from '../../../core/telemetry/logger.js';
import { DRAFT_PROBLEM_CODES } from '../constants.js';
import type { DraftContext } from '../types.js';
import { issueUpdateFingerprint } from '../updates-store.js';
import { InvalidPeerReply, type PeerReply, type PeerRequest } from './peer.js';
import { forEachPeer, type PeerLease } from './pool.js';
import type { BoardBinding, BoardChange, BrainstormStore, RoundKey } from './store.js';

interface DiscussionInput {
  id: string;
  store: BrainstormStore;
  binding: BoardBinding;
  lease: PeerLease;
  context: DraftContext;
  resume?: RoundKey;
  checkAccess(): void;
  prepareCandidate(draft: DraftedIssueDto): DraftedIssueDto;
}

export function discussionProblem(error: unknown): ProblemCode {
  return error instanceof ApiFailure ? error.code : DRAFT_PROBLEM_CODES[classifyDraftFailure(error)];
}

function roundContext({ store, binding, id, context }: DiscussionInput, key: RoundKey, stage: BrainstormStage) {
  type Post = PeerRequest['posts'][number];
  const required: Post[] = [];
  const objections = new Map<number, Post>();
  const recent: Post[] = [];
  const valid = store.validVerdicts(key);
  let omitted = false;
  let cursor = 0;
  let page;
  do {
    page = store.read(binding, id, cursor);
    for (const { at: _at, ...post } of page.posts) {
      if (post.kind === 'idea') continue; // Already supplied by the seed.
      if ((post.kind === 'object' || post.kind === 'agree') && !post.version && !valid.has(post.sequence)) continue;
      if (post.round === key.round && post.kind !== 'guidance') {
        if (stage === 'propose' || (stage === 'verdict' && post.kind !== 'proposal')) continue;
        if (post.kind === 'agree' || post.kind === 'object') objections.delete(post.peer!);
      }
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
  const { missingContext: _, ...repository } = context;
  return { context: repository, current: page.current, round: key.round, omitted, posts: required.sort((a, b) => a.sequence - b.sequence) };
}

async function runRound(input: DiscussionInput, key: RoundKey, signal: AbortSignal, first: boolean) {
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
          kind: 'verdict', peer, credits,
          verdict: reply.verdict, explanation: reply.explanation,
        };
    }
  };
  const ask = async (stage: BrainstormStage, peer: number, request: PeerRequest): Promise<ProblemCode | undefined> => {
    signal.throwIfAborted();
    checkAccess();
    const progress = { kind: 'progress', stage, peer } as const;
    if (!store.record(key, { ...progress, status: request.correction ? 'correcting' : 'working' })) {
      store.record(key, { ...progress, status: 'failed', problem: 'DRAFT_INVALID_RESPONSE' });
      return 'DRAFT_INVALID_RESPONSE';
    }
    signal.throwIfAborted();
    let credits: number | null = null;
    let change: BoardChange;
    const started = performance.now();
    const timing = () => ({ phase: stage, attempts: request.correction ? 2 : 1, durationMs: Math.round(performance.now() - started) });
    try {
      const reply = await raceWithAbort(lease.peers[peer - 1]!.ask(request, signal), signal);
      credits = reply.credits;
      signal.throwIfAborted();
      checkAccess();
      change = acceptedChange(peer, request, reply);
    } catch (error) {
      if (error instanceof InvalidPeerReply) credits = error.credits;
      store.record(key, { kind: 'usage', peer, credits });
      const unsafe = error instanceof InvalidPeerReply && !error.correctable;
      const problem = unsafe ? 'DRAFT_INVALID_INPUT' : discussionProblem(error);
      logEvent('warn', 'BRAINSTORM_TURN_FAILED', {
        ...timing(), category: problem, timedOut: problem === 'DRAFT_TIMEOUT' || problem === 'BRAINSTORM_ROUND_TIMEOUT',
      });
      signal.throwIfAborted();
      if (problem === 'DRAFT_INVALID_RESPONSE' && !request.correction) {
        return ask(stage, peer, { ...request, correction: true });
      }
      store.record(key, { ...progress, status: 'failed', problem });
      if (problem === 'DRAFT_INVALID_RESPONSE' || problem === 'DRAFT_TIMEOUT') return problem;
      throw new ApiFailure(problem);
    }
    const recorded = store.record(key, change);
    if (!recorded) store.record(key, { kind: 'usage', peer, credits });
    logEvent('info', 'BRAINSTORM_TURN_COMPLETED', { ...timing(), outcome: recorded ? 'submitted' : 'superseded' });
    return undefined;
  };
  const stages = { propose: 'contribute', verdict: 'review', draft: 'revise' } as const;
  for (const stage of ['propose', 'verdict', 'draft'] as const) {
    signal.throwIfAborted();
    const progress = store.read(input.binding, key.id).progress;
    if (progress?.stage !== stage) continue;
    const selected = progress.steps.filter(s => s.status !== 'submitted').map(s => s.peer);
    const snapshot = roundContext(input, key, stage);
    if (!first) await lease.fresh(selected, signal);
    first = false;
    let failure: ProblemCode | undefined;
    await forEachPeer(lease.peers.length, async index => {
      const peer = index + 1;
      if (!selected.includes(peer)) return;
      const posts = stage === 'verdict' ? snapshot.posts.filter(post =>
        !(post.round === key.round && post.kind === 'proposal' && post.peer === peer)) : snapshot.posts;
      const problem = await ask(stage, peer, { ...snapshot, posts, stage: stages[stage] });
      failure ??= problem;
    });
    if (failure) throw new ApiFailure(failure);
  }
}

export async function runDiscussion(input: DiscussionInput, signal: AbortSignal): Promise<void> {
  const { id, binding, store, lease } = input;
  const digest = issueUpdateFingerprint(input.context);
  let first = true;
  try {
    while (true) {
      const key = (first && input.resume) || store.beginRound(binding, id, digest);
      if (!key) return;
      const turn = new AbortController();
      const extraGroups = Math.ceil(lease.peers.length / BRAINSTORM_SLOTS) - 1;
      const timer = setTimeout(() => {
        logEvent('warn', 'BRAINSTORM_ROUND_TIMEOUT', { timedOut: true, durationMs: 180_000 + extraGroups * 90_000 });
        turn.abort(new ApiFailure('BRAINSTORM_ROUND_TIMEOUT'));
      }, 180_000 + extraGroups * 90_000);
      let redirected = false;
      const unsubscribe = store.subscribe(id, (notice, guidanceSequence) => {
        redirected = guidanceSequence !== key.guidanceSequence;
        if (redirected || notice.state === 'paused' || notice.state === 'archived') turn.abort();
      });
      try {
        const board = store.read(binding, id);
        if (board.state !== 'discussing' || board.guidanceSequence !== key.guidanceSequence) {
          store.pauseIfDiscussing(id, 'BRAINSTORM_CHANGED');
          return;
        }
        if (lease.peers.length !== board.roster.length) throw new ApiFailure('BRAINSTORM_BUSY');
        await runRound(input, key, AbortSignal.any([signal, turn.signal]), first);
      } catch (error) {
        if (!redirected || signal.aborted) {
          store.record(key, { kind: 'pause', problem: discussionProblem(error) });
          return;
        }
      } finally {
        first = false;
        clearTimeout(timer);
        unsubscribe();
        turn.abort();
      }
    }
  } finally {
    await lease.release();
  }
}
