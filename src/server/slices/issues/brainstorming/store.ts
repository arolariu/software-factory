import { randomBytes, randomUUID } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type {
  BrainstormAcceptedDto, BrainstormCandidate, BrainstormCommandDto, BrainstormDetailDto,
  BrainstormLibraryDto, BrainstormListDto, BrainstormMember, BrainstormNoticeDto, BrainstormPost, BrainstormSummaryDto,
  BrainstormStage, BrainstormVote, StartBrainstormDto,
} from '../../../../shared/slices/issues/brainstorm.js';
import {
  BRAINSTORM_PAGE_SIZE, ISSUE_DRAFT_PROMPT_MAX_LENGTH, ISSUE_TITLE_MAX_LENGTH,
} from '../../../../shared/slices/issues/constants.js';
import type { DraftedIssueDto } from '../../../../shared/slices/issues/schemas.js';
import { ApiFailure, type ProblemCode } from '../../../core/http/problems.js';
import { containsSecrets } from '../../../core/security/activity-redact.js';
import { createCursorCodec } from '../../repositories/module.js';
import { BRAINSTORM_PRUNE_BATCH_SIZE } from '../constants.js';
import type { WaitingDiscussion } from '../types.js';
import { issueUpdateFingerprint } from '../updates-store.js';
import { createPublicationStore } from './publication-store.js';
import { createRoundStore } from './round-store.js';

export interface BoardBinding {
  ownerId: string;
  connectionId: string;
  generation: number;
  provider: 'github' | 'local_git';
  repositoryId: string;
}
export interface LibraryQuery { repo?: string; state?: BrainstormNoticeDto['state']; cursor?: string }
export interface RoundKey { id: string; round: number; guidanceSequence: number; attempt: number }
export interface RecoveryContext { digest: string; verified: boolean }
type StoredSeed = StartBrainstormDto['seed'] & Pick<BrainstormDetailDto, 'missingContext'>;
export type BoardChange =
  | { kind: 'pause'; problem: ProblemCode }
  | { kind: 'progress'; stage: BrainstormStage; peer: number; status: 'working' | 'correcting' | 'failed'; problem?: ProblemCode }
  | ({ kind: 'verdict'; credits?: number | null } & BrainstormVote)
  | { kind: 'usage'; peer: number; credits: number | null }
  | { kind: 'proposal'; peer: number; text: string; credits?: number | null }
  | { kind: 'candidate'; peer: number; draft: DraftedIssueDto; summary: string; credits?: number | null };
export type BoardRow = BrainstormNoticeDto & {
  accountId: string; title: string; seed: string | null; roster: string;
  displayName: string | null;
  round: number; remaining: number; version: number; guidanceSequence: number;
  updatedAt: number; problem: ProblemCode | null;
};
const scope = `owner_id=@ownerId AND connection_id=@connectionId AND generation=@generation
  AND provider=@provider AND repository_id=@repositoryId`;
const columns = `id,title,display_name AS displayName,sequence,state,updated_at AS updatedAt`;
// Guidance after a round leaves a board without a current one.
const currentRound = `LEFT JOIN issue_brainstorm_rounds r ON r.board_id=b.id AND r.round=b.round
  AND r.guidance_sequence=b.guidance_sequence`;
const iso = (ms: number) => new Date(ms).toISOString();
const summary = (row: Pick<BoardRow, keyof BrainstormSummaryDto>): BrainstormSummaryDto => ({
  id: row.id, title: row.title, sequence: row.sequence, state: row.state, updatedAt: iso(row.updatedAt),
  ...(row.displayName && { displayName: row.displayName }),
});
const changed = (): never => { throw new ApiFailure('BRAINSTORM_CHANGED'); };

export function rosterFor(input: StartBrainstormDto): BrainstormMember[] {
  return Array.from({ length: input.agents }, (_, index) => {
    const choice = index % 2 === 1 && input.secondary ? input.secondary : input.primary;
    return { peer: index + 1, model: choice.model, reasoningEffort: choice.reasoningEffort ?? null,
      credits: null, usageIncomplete: false };
  });
}

export function createBrainstormStore(db: SQLite.Database, now: () => number = Date.now, cursorKey: Uint8Array = randomBytes(32)) {
  const libraryCursor = createCursorCodec(cursorKey);
  const byId = db.prepare<[string], BoardRow>(`SELECT ${columns},account_id AS accountId,seed,roster,round,remaining,
    version,guidance_sequence AS guidanceSequence,problem FROM issue_brainstorms WHERE id=?`);
  const scoped = db.prepare<[BoardBinding & { id: string }], { id: string }>(
    `SELECT id FROM issue_brainstorms WHERE id=@id AND ${scope}`);
  function requireBoard(binding: BoardBinding, id: string): BoardRow {
    if (!scoped.get({ ...binding, id })) throw new ApiFailure('NOT_FOUND');
    return byId.get(id)!;
  }
  type Listener = (notice: BrainstormNoticeDto, guidanceSequence: number) => void;
  const listeners = new Map<string, Set<Listener>>();
  function notify(id: string) {
    const { sequence, state, guidanceSequence } = byId.get(id)!;
    for (const listener of listeners.get(id) ?? []) listener({ id, sequence, state }, guidanceSequence);
  }
  const publication = createPublicationStore(db, now, notify);
  const rounds = createRoundStore(db);
  const authorized = `FROM json_each(@bindings) a JOIN issue_brainstorms b ON
    b.owner_id=json_extract(a.value,'$.ownerId') AND b.connection_id=json_extract(a.value,'$.connectionId')
    AND b.generation=json_extract(a.value,'$.generation') AND b.provider=json_extract(a.value,'$.provider')
    AND b.repository_id=json_extract(a.value,'$.repositoryId')`;
  const libraryCounts = db.prepare<[{ bindings: string }], { state: BoardRow['state']; total: number }>(
    `SELECT b.state,count(*) AS total ${authorized} GROUP BY b.state`);
  type LibraryRow = Pick<BoardRow, keyof BrainstormSummaryDto | 'round'> &
    Pick<BrainstormLibraryDto['items'][number], 'connectionId' | 'repoId' | 'agents' | 'stage'>;
  const libraryPage = db.prepare<[{
    bindings: string; state: BoardRow['state'] | null; before: number | null; cursor: string | null;
  }], LibraryRow>(`SELECT b.id,b.title,b.display_name AS displayName,b.sequence,b.state,b.updated_at AS updatedAt,
    b.round,b.connection_id AS connectionId,json_extract(a.value,'$.repoId') AS repoId,
    json_array_length(b.roster) AS agents,r.stage ${authorized}
    ${currentRound}
    WHERE (@state IS NULL OR b.state=@state)
    AND (@before IS NULL OR b.updated_at<@before OR (b.updated_at=@before AND b.id>@cursor))
    ORDER BY b.updated_at DESC,b.id LIMIT ${BRAINSTORM_PAGE_SIZE + 1}`);
  function library(allowed: readonly (BoardBinding & { repoId: string })[], query: LibraryQuery): BrainstormLibraryDto {
    const selected = allowed.filter(b => !query.repo || b.repoId === query.repo)
      .sort((a, b) => a.connectionId.localeCompare(b.connectionId));
    const bindings = JSON.stringify(selected);
    const counts = { discussing: 0, paused: 0, ready: 0, archived: 0, publishing: 0, uncertain: 0, published: 0 };
    for (const { state, total } of libraryCounts.all({ bindings })) counts[state] = total;
    const state = query.state ?? null;
    // Authenticate the original sort position, not the boundary board's mutable name, time or status.
    const scope = issueUpdateFingerprint({ bindings: selected, repo: query.repo, state });
    const position = libraryCursor.decode<string>(query.cursor, 'brainstorm-library', scope, '');
    const [time, id] = position.split(' ');
    const rows = libraryPage.all({ bindings, before: time ? Number(time) : null, cursor: id ?? null, state });
    const items = rows.slice(0, BRAINSTORM_PAGE_SIZE).map(row => ({
      ...summary(row), round: row.round, agents: row.agents, stage: row.stage, connectionId: row.connectionId, repoId: row.repoId,
    }));
    const last = rows[items.length - 1];
    const nextCursor = last && rows.length > items.length
      ? libraryCursor.encode('brainstorm-library', scope, `${last.updatedAt} ${last.id}`) : null;
    return { counts, items, nextCursor };
  }
  // A board the owner paused has neither a problem nor a finished round. One that they took back out of the archive can have
  // a round that ended in agreement. If guidance came during the last round, that round never finished, and beginning another
  // one paused the board. That's a change without a request. The owner's own pause has one.
  const waiting = db.prepare<[string], Omit<WaitingDiscussion, 'since'> & Pick<BoardRow, 'updatedAt'> & Pick<BoardBinding, 'generation'>>(
    `SELECT b.id,b.connection_id AS connectionId,b.generation,coalesce(b.display_name,b.title) AS title,b.state,
    b.updated_at AS updatedAt FROM issue_brainstorms b ${currentRound}
    WHERE b.owner_id=? AND (b.state IN ('ready','uncertain') OR (b.state='paused' AND (b.problem IS NOT NULL
      OR (r.stage='complete' AND EXISTS (SELECT 1 FROM issue_brainstorm_steps s JOIN issue_brainstorm_posts p
        ON p.board_id=s.board_id AND p.sequence=s.post_sequence
        WHERE s.board_id=b.id AND s.round=b.round AND p.kind='object'))
      OR (b.remaining=0 AND EXISTS (SELECT 1 FROM issue_brainstorm_rounds p WHERE p.board_id=b.id AND p.round=b.round
          AND p.guidance_sequence<b.guidance_sequence AND p.stage<>'complete')
        AND b.sequence-b.guidance_sequence>(SELECT count(*) FROM issue_brainstorm_requests q
          WHERE q.owner_id=b.owner_id AND q.board_id=b.id AND q.sequence>b.guidance_sequence)))))`);
  const insertPost = db.prepare(`INSERT INTO issue_brainstorm_posts
    (board_id,sequence,round,peer,version,kind,text,posted_at) VALUES (?,?,?,?,?,?,?,?)`);
  const post = (row: BoardRow, kind: BrainstormPost['kind'], text: string, peer: number | null = null, version = row.version || null) =>
    insertPost.run(row.id, row.sequence, row.round, peer, version, kind, text, now());
  const votes = rounds.votes;
  const unanimous = (row: BoardRow) => {
    const round = rounds.current(row);
    if (round && (round.stage !== 'complete' || round.baseVersion + 1 !== row.version)) return false;
    const current = votes(row);
    return current.length === JSON.parse(row.roster).length && current.every(v => v.verdict === 'agree');
  };
  const update = db.prepare(`UPDATE issue_brainstorms SET state=@state,sequence=@sequence,
    guidance_sequence=@guidanceSequence,round=@round,remaining=@remaining,version=@version,roster=@roster,
    title=@title,display_name=@displayName,problem=@problem,updated_at=@updatedAt WHERE id=@id`);
  function save(row: BoardRow) {
    update.run({ ...row, updatedAt: now() });
    return { id: row.id, sequence: row.sequence };
  }
  const lookup = db.prepare<[string, string], BrainstormAcceptedDto & { fingerprint: string }>(
    'SELECT board_id AS id,sequence,fingerprint FROM issue_brainstorm_requests WHERE owner_id=? AND request_id=?');
  type Request = StartBrainstormDto | BrainstormCommandDto;
  function replay(binding: BoardBinding, id: string | null, input: Request): BrainstormAcceptedDto | undefined {
    const existing = lookup.get(binding.ownerId, input.requestId);
    if (!existing) return;
    if (existing.fingerprint !== issueUpdateFingerprint({ binding, id, input })) throw new ApiFailure('REQUEST_ID_REUSED');
    return { id: existing.id, sequence: existing.sequence };
  }
  const insertRequest = db.prepare(
    'INSERT INTO issue_brainstorm_requests (owner_id,request_id,fingerprint,board_id,sequence) VALUES (?,?,?,?,?)',
  );
  const insertBoard = db.prepare(`INSERT INTO issue_brainstorms
    (id,owner_id,connection_id,generation,provider,repository_id,account_id,title,seed,roster,state,sequence,guidance_sequence,updated_at)
    VALUES (@id,@ownerId,@connectionId,@generation,@provider,@repositoryId,@accountId,@title,@seed,@roster,'discussing',1,1,@updatedAt)`);
  const insertVersion = db.prepare(
    'INSERT INTO issue_brainstorm_versions (board_id,version,round,guidance_sequence,candidate,digest) VALUES (?,?,?,?,?,?)',
  );
  const publishedResult = db.prepare<[string], { result: string }>(
    "SELECT result FROM issue_brainstorm_publications WHERE board_id=? AND state='confirmed'",
  );
  const originOf = db.prepare<[string, string], { connectionId: string; startRequestId: string | null }>(`
    SELECT b.connection_id AS connectionId, r.request_id AS startRequestId
    FROM issue_brainstorms b LEFT JOIN issue_brainstorm_requests r
    ON r.owner_id=b.owner_id AND r.board_id=b.id AND r.sequence=1
    WHERE b.owner_id=? AND b.id=?`);
  const pauseBoard = db.prepare(`UPDATE issue_brainstorms SET state='paused',problem=?,sequence=sequence+1,updated_at=?
    WHERE id=? AND state='discussing'`);
  const saveMissingContext = db.prepare(`UPDATE issue_brainstorms SET seed=json_set(seed,'$.missingContext',json(@missing)),
    sequence=sequence+1,updated_at=@now WHERE id=@id AND state='discussing'
    AND coalesce(json_extract(seed,'$.missingContext'),'[]')<>@missing`);
  const boardsPage = db.prepare<[Record<string, string | number | null>], BoardRow>(`SELECT ${columns} FROM issue_brainstorms WHERE ${scope}
    AND (@before IS NULL OR updated_at<@before OR (updated_at=@before AND id>@cursor))
    ORDER BY updated_at DESC,id LIMIT @limit`);
  const discussingBoards = db.prepare<[], BoardRow>(
    `SELECT id,roster,round FROM issue_brainstorms WHERE state='discussing'`,
  );
  const openPeers = db.prepare<[string, number], { peer: number }>(`SELECT peer FROM issue_brainstorm_steps
    WHERE board_id=? AND round=? AND status IN ('working','correcting')`);
  const saveRoster = db.prepare('UPDATE issue_brainstorms SET roster=? WHERE id=?');
  const cancelDiscussions = db.prepare(`UPDATE issue_brainstorms SET state='paused',problem='DRAFT_CANCELLED',
    sequence=sequence+1,updated_at=? WHERE state='discussing'`);
  const expiredBoards = db.prepare<[number, number], { id: string }>(`SELECT id FROM issue_brainstorms
    WHERE state='published' AND seed IS NOT NULL AND updated_at<? LIMIT ?`);
  // Rounds go first: their steps refer to posts.
  const discussionRows = [
    db.prepare('DELETE FROM issue_brainstorm_rounds WHERE board_id=?'),
    db.prepare('DELETE FROM issue_brainstorm_votes WHERE board_id=?'),
    db.prepare('DELETE FROM issue_brainstorm_versions WHERE board_id=?'),
    db.prepare('DELETE FROM issue_brainstorm_posts WHERE board_id=?'),
  ];
  const clearBoard = db.prepare(
    "UPDATE issue_brainstorms SET seed=NULL,display_name=NULL,title='Published work item' WHERE id=?",
  );

  function execute(binding: BoardBinding, id: string | null, input: Request, work: () => BrainstormAcceptedDto) {
    const existing = replay(binding, id, input);
    if (existing) return existing;
    const accepted = db.transaction(() => {
      const result = work();
      insertRequest.run(
        binding.ownerId, input.requestId, issueUpdateFingerprint({ binding, id, input }), result.id, result.sequence,
      );
      return result;
    }).immediate();
    notify(accepted.id);
    return accepted;
  }
  function start(binding: BoardBinding, input: StartBrainstormDto) {
    return execute(binding, null, input, () => {
      const id = randomUUID();
      const seed = JSON.stringify(input.seed);
      const idea = input.seed.prompt?.trim() || input.seed.title?.trim() || input.seed.body?.trim();
      if (!idea || containsSecrets(input.seed)) throw new ApiFailure('DRAFT_INVALID_INPUT');
      insertBoard.run({ ...binding, id, accountId: input.accountId, title: idea.slice(0, ISSUE_TITLE_MAX_LENGTH),
          seed, roster: JSON.stringify(rosterFor(input)), updatedAt: now() });
      post(byId.get(id)!, 'idea', idea.slice(0, ISSUE_DRAFT_PROMPT_MAX_LENGTH));
      return { id, sequence: 1 };
    });
  }
  function command(binding: BoardBinding, id: string, input: BrainstormCommandDto, context?: RecoveryContext) {
    return execute(binding, id, input, () => {
      const row = requireBoard(binding, id);
      if (input.expectedSequence > row.sequence) changed();
      if (input.action !== 'rename' && input.expectedSequence < row.sequence) {
        const stopping = row.state === 'discussing' && (input.action === 'pause' || input.action === 'archive');
        if (!stopping && (input.action !== 'post' || input.expectedSequence < row.guidanceSequence)) changed();
        // The final draft beat an in-flight message. Save it, but don't spend another round.
        if (row.state === 'ready') row.state = 'paused';
      }
      const state = row.state;
      if (input.action === 'retry' || input.action === 'review_saved') {
        if (!context) throw new ApiFailure('BRAINSTORM_CHANGED');
        rounds.resume(row, context, input.action, input.attempt, input.planId);
      }
      row.sequence++;
      if (input.action !== 'rename') row.problem = null;
      switch (input.action) {
        case 'rename':
          if (state === 'published' || state === 'publishing' || state === 'uncertain') changed();
          if (!input.name.trim() || containsSecrets(input.name)) throw new ApiFailure('DRAFT_INVALID_INPUT');
          row.displayName = input.name.trim();
          break;
        case 'retry':
        case 'review_saved':
          row.state = 'discussing';
          row.remaining = 0;
          break;
        case 'post':
        case 'refine':
          if (input.action === 'refine' ? state !== 'ready' : state !== 'discussing' && state !== 'paused') changed();
          if (!input.text.trim() || containsSecrets(input.text)) throw new ApiFailure('DRAFT_INVALID_INPUT');
          row.guidanceSequence = row.sequence;
          post(row, 'guidance', input.text.trim());
          if (input.action === 'refine') { row.remaining = 1; row.state = 'discussing'; }
          break;
        case 'pause':
          if (state !== 'discussing') changed();
          row.state = 'paused';
          break;
        case 'continue':
          if (state !== 'paused') changed();
          row.state = 'discussing';
          row.remaining = 1;
          break;
        case 'archive':
          if (!['paused', 'discussing', 'ready'].includes(state)) changed();
          row.state = 'archived';
          break;
        case 'resume':
          if (state !== 'archived') changed();
          row.state = 'paused';
          break;
        case 'approve':
          if (state !== 'ready' || row.version !== input.version || !unanimous(row)) {
            throw new ApiFailure('BRAINSTORM_NO_CONSENSUS');
          }
          publication.reserve(id, row.version);
          row.state = 'publishing';
          break;
        case 'recheck':
          if (state !== 'uncertain') changed();
          row.state = 'publishing';
          break;
      }
      if (state === 'discussing' && (input.action === 'post' || input.action === 'pause' || input.action === 'archive')) {
        rounds.interrupt(id, 'DRAFT_CANCELLED');
      }
      return save(row);
    });
  }
  const begin = db.transaction((binding: BoardBinding, id: string, contextDigest: string) => {
    const row = requireBoard(binding, id);
    if (row.state !== 'discussing') return null;
    row.sequence++;
    if (!row.remaining) row.state = 'paused';
    else {
      row.remaining--;
      row.round++;
      rounds.start(row, contextDigest);
    }
    save(row);
    return row;
  });
  function beginRound(binding: BoardBinding, id: string, contextDigest: string): RoundKey | null {
    const row = begin.immediate(binding, id, contextDigest);
    if (row) notify(id);
    return !row || row.state === 'paused' ? null :
      { id, round: row.round, guidanceSequence: row.guidanceSequence, attempt: 1 };
  }
  const recordChange = db.transaction((key: RoundKey, change: BoardChange) => {
    const row = byId.get(key.id);
    if (!row) return false;
    // A cancelled turn can still cost credits, but must never post or vote on a newer round.
    if (change.kind !== 'usage' && (row.state !== 'discussing' || row.round !== key.round ||
      row.guidanceSequence !== key.guidanceSequence || rounds.current(row)?.attempt !== key.attempt)) return false;
    row.sequence++;
    if (change.kind === 'pause') {
      rounds.interrupt(row.id, change.problem);
      row.problem = change.problem;
      row.state = 'paused';
    } else if (change.kind === 'progress') {
      if (change.peer < 1 || change.peer > JSON.parse(row.roster).length ||
          !rounds.step(row, change.stage, change.peer, change.status, change.problem)) return false;
    } else {
      const roster: BrainstormMember[] = JSON.parse(row.roster);
      const member = roster[change.peer - 1];
      if (!member) return false;
      if (change.kind !== 'usage') {
        const stage = change.kind === 'proposal' ? 'propose' : change.kind === 'verdict' ? 'verdict' : 'draft';
        if (!rounds.step(row, stage, change.peer, 'submitted')) return false;
      }
      if (change.kind === 'usage' && change.credits === null && member.usageIncomplete) return false;
      if (change.credits == null) member.usageIncomplete = true;
      else member.credits = (member.credits ?? 0) + change.credits;
      row.roster = JSON.stringify(roster);
      switch (change.kind) {
        case 'verdict':
          post(row, change.verdict, change.explanation, change.peer, null);
          break;
        case 'proposal':
          post(row, 'proposal', change.text, change.peer);
          break;
        case 'candidate': {
          row.version++;
          row.title = change.draft.title;
          const candidate = { ...change.draft, version: row.version, summary: change.summary };
          insertVersion.run(
            row.id, row.version, row.round, row.guidanceSequence, JSON.stringify(candidate), issueUpdateFingerprint(change.draft),
          );
          post(row, 'revision', change.summary, change.peer);
          if (unanimous(row)) row.state = 'ready';
          else if (!row.remaining) row.state = 'paused';
          break;
        }
        case 'usage':
          break;
      }
    }
    save(row);
    return true;
  });
  const versions = db.prepare<[string], { candidate: string }>(
    'SELECT candidate FROM issue_brainstorm_versions WHERE board_id=? ORDER BY version DESC LIMIT 2');
  const page = db.prepare<[string, number, number], Omit<BrainstormPost, 'at'> & { postedAt: number }>(
    'SELECT sequence,round,peer,version,kind,text,posted_at AS postedAt FROM issue_brainstorm_posts WHERE board_id=? AND sequence>? ORDER BY sequence LIMIT ?');
  function read(binding: BoardBinding, id: string, afterSeq = 0): BrainstormDetailDto {
    const row = requireBoard(binding, id);
    const seed: StoredSeed | null = row.seed && JSON.parse(row.seed);
    const round = rounds.current(row);
    const recovery = rounds.recovery(row, round);
    const [current, previous] = versions.all(id).map<BrainstormCandidate>(v => JSON.parse(v.candidate));
    const posts = page.all(id, afterSeq, BRAINSTORM_PAGE_SIZE + 1);
    const result = publishedResult.get(id);
    return {
      ...summary(row), roster: JSON.parse(row.roster), guidanceSequence: row.guidanceSequence,
      decisionBasis: round ? 'idea' : 'draft',
      ...(round && { progress: rounds.progress(row, round) }),
      ...(recovery && { recovery }),
      ...(seed?.missingContext?.length && { missingContext: seed.missingContext }),
      round: row.round, remaining: row.remaining, problem: row.problem, current: current ?? null,
      previous: previous ?? null, votes: votes(row), publication: result ? JSON.parse(result.result) : null,
      nextCursor: posts.length > BRAINSTORM_PAGE_SIZE ? posts[BRAINSTORM_PAGE_SIZE - 1]!.sequence : null,
      posts: posts.slice(0, BRAINSTORM_PAGE_SIZE).map(({ postedAt, ...p }) => ({ ...p, at: iso(postedAt) })),
    };
  }
  return {
    publication, start, command, replay, read, beginRound, library,
    /** The owner's boards that wait for them, also those from an earlier connection generation. */
    waiting: (ownerId: string) => waiting.all(ownerId).map(({ updatedAt, ...row }) => ({ ...row, since: iso(updatedAt) })),
    workspaceOrigin(ownerId: string, id: string) {
      // Only Start commits sequence 1. Later commands must not replace its receipt.
      return originOf.get(ownerId, id);
    },
    validVerdicts: rounds.validVerdicts,
    preview: (binding: BoardBinding, id: string, context: RecoveryContext) => rounds.preview(requireBoard(binding, id), context),
    history: (binding: BoardBinding, id: string, before?: number) => rounds.history(requireBoard(binding, id).id, before),
    pauseIfDiscussing(id: string, problem: ProblemCode) {
      const result = pauseBoard.run(problem, now(), id);
      if (result.changes) notify(id);
    },
    setMissingContext(id: string, missing: BrainstormDetailDto['missingContext'] = []) {
      // Keep the read status with the private seed, not in a post or a transient problem code.
      const result = saveMissingContext.run({ id, missing: JSON.stringify(missing), now: now() });
      if (result.changes) notify(id);
    },
    seed(binding: BoardBinding, id: string): { accountId: string; input: StartBrainstormDto['seed'] } {
      const row = requireBoard(binding, id);
      if (!row.seed) throw new ApiFailure('BRAINSTORM_CHANGED');
      const { missingContext: _, ...input }: StoredSeed = JSON.parse(row.seed);
      return { accountId: row.accountId, input };
    },
    list(binding: BoardBinding, cursor?: string): BrainstormListDto {
      const before = cursor ? requireBoard(binding, cursor).updatedAt : null;
      const rows = boardsPage.all({ ...binding, before, cursor: cursor ?? null, limit: BRAINSTORM_PAGE_SIZE + 1 });
      const items = rows.slice(0, BRAINSTORM_PAGE_SIZE).map(summary);
      return { items, nextCursor: rows.length > items.length ? items.at(-1)!.id : null };
    },
    record(key: RoundKey, change: BoardChange) {
      const recorded = recordChange.immediate(key, change);
      if (recorded) notify(key.id);
      return recorded;
    },
    subscribe(id: string, listener: Listener) {
      const set = listeners.get(id) ?? new Set<Listener>();
      set.add(listener);
      listeners.set(id, set);
      return () => {
        set.delete(listener);
        if (!set.size) listeners.delete(id);
      };
    },
    recoverInterrupted: db.transaction(() => {
      for (const row of discussingBoards.all()) {
        const interrupted = openPeers.all(row.id, row.round);
        if (!interrupted.length) continue;
        const roster: BrainstormMember[] = JSON.parse(row.roster);
        for (const { peer } of interrupted) roster[peer - 1]!.usageIncomplete = true;
        saveRoster.run(JSON.stringify(roster), row.id);
        rounds.interrupt(row.id, 'DRAFT_CANCELLED');
      }
      cancelDiscussions.run(now());
      publication.recover();
    }).immediate,
    prunePublished: db.transaction((before: number) => {
      const rows = expiredBoards.all(before, BRAINSTORM_PRUNE_BATCH_SIZE);
      for (const { id } of rows) {
        for (const deleteRows of discussionRows) deleteRows.run(id);
        clearBoard.run(id);
      }
      return rows.length;
    }).immediate,
  };
}
export type BrainstormStore = ReturnType<typeof createBrainstormStore>;
