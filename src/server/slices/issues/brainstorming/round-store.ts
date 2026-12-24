import type SQLite from 'better-sqlite3';
import type {
  BrainstormCandidate, BrainstormHistoryDto, BrainstormProgress, BrainstormRecoveryDto, BrainstormStage,
  BrainstormVote,
} from '../../../../shared/slices/issues/brainstorm.js';
import { BRAINSTORM_CORRECTIONS } from '../../../../shared/slices/issues/constants.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { issueUpdateFingerprint } from '../updates-store.js';
import type { BoardRow, RecoveryContext, RoundKey } from './store.js';

type Checkpoint = RoundKey & {
  contextDigest: string; baseVersion: number; stage: BrainstormProgress['stage']; corrections: number;
};
type Step = BrainstormProgress['steps'][number] & { stage: BrainstormStage; corrected: number };
const count = (row: BoardRow): number => JSON.parse(row.roster).length;
const writer = (row: BoardRow) => (row.round - 1) % count(row) + 1;
const changed = (): never => { throw new ApiFailure('BRAINSTORM_CHANGED'); };

// All mutations participate in the board transaction. Only the board publishes notices.
export function createRoundStore(db: SQLite.Database) {
  const checkpoint = db.prepare<[string, number], Checkpoint>(`SELECT board_id AS id, round, attempt,
    guidance_sequence AS guidanceSequence, base_version AS baseVersion, context_digest AS contextDigest,
    stage, corrections FROM issue_brainstorm_rounds WHERE board_id=? AND round=?`);
  const steps = db.prepare<[string, number], Step>(`SELECT peer,stage,status,problem,corrected
    FROM issue_brainstorm_steps WHERE board_id=? AND round=? ORDER BY peer`);
  const ballot = db.prepare<[string, number], BrainstormVote>(`SELECT s.peer, p.kind AS verdict, p.text AS explanation
    FROM issue_brainstorm_steps s JOIN issue_brainstorm_posts p
    ON p.board_id=s.board_id AND p.sequence=s.post_sequence
    WHERE s.board_id=? AND s.round=? AND s.stage='verdict' AND s.status='submitted' ORDER BY s.peer`);
  const oldVotes = db.prepare<[string, number, number], BrainstormVote>(`SELECT peer,verdict,explanation
    FROM issue_brainstorm_votes WHERE board_id=? AND version=? AND guidance_sequence=? ORDER BY peer`);
  const create = db.prepare(`INSERT INTO issue_brainstorm_rounds
    (board_id,round,guidance_sequence,base_version,context_digest,stage)
    VALUES (@id,@round,@guidanceSequence,@version,@digest,'propose')`);

  function current(row: BoardRow) {
    const round = checkpoint.get(row.id, row.round);
    return round?.guidanceSequence === row.guidanceSequence ? round : undefined;
  }
  function votes(row: BoardRow) {
    return current(row) ? ballot.all(row.id, row.round) : oldVotes.all(row.id, row.version, row.guidanceSequence);
  }
  function progress(row: BoardRow, round: Checkpoint): BrainstormProgress {
    const all = steps.all(row.id, row.round);
    const submitted = (stage: BrainstormStage) => all.filter(s => s.stage === stage && s.status === 'submitted').length;
    const stage = round.stage;
    const peers = stage === 'complete' ? [] : stage === 'draft' ? [writer(row)] :
      Array.from({ length: count(row) }, (_, i) => i + 1);
    return {
      stage, attempt: round.attempt, writer: writer(row), corrections: round.corrections,
      proposals: submitted('propose'), verdicts: submitted('verdict'),
      steps: peers.map(peer => {
        const step = all.find(s => s.peer === peer && s.stage === stage);
        return { peer, status: step?.status ?? 'queued', problem: step?.problem ?? null };
      }),
    };
  }
  function recovery(row: BoardRow, round = current(row)) {
    if (!round || round.stage === 'complete' || row.state !== 'paused' || row.problem === 'BRAINSTORM_CONTEXT_FULL' ||
      row.problem === 'DRAFT_INVALID_INPUT' || row.problem === 'BRAINSTORM_REPLY_WITHHELD') return;
    // Rounds upgraded from before checkpoints have an empty digest: nobody recorded their context.
    return round.contextDigest ? 'retry' : 'review_saved';
  }
  function preview(row: BoardRow, { digest, verified }: RecoveryContext): BrainstormRecoveryDto {
    const round = current(row);
    if (!round || !recovery(row, round)) return changed();
    const context = !round.contextDigest || !verified ? 'unknown' : round.contextDigest === digest ? 'unchanged' : 'changed';
    const { attempt } = round;
    const n = count(row);
    const all = steps.all(row.id, row.round);
    const pending = (stage: BrainstormStage) => (stage === 'draft' ? [writer(row)] : Array.from({ length: n }, (_, i) => i + 1))
      .filter(peer => stage === 'verdict' && context !== 'unchanged' ||
        !all.some(s => s.stage === stage && s.peer === peer && s.status === 'submitted'));
    const proposals = pending('propose'), verdicts = pending('verdict');
    const normal = proposals.length + verdicts.length + 1;
    const stage = proposals.length ? 'propose' : verdicts.length ? 'verdict' : 'draft';
    const peers = pending(stage);
    const action = context === 'unchanged' ? 'retry' : 'review_saved';
    const planId = issueUpdateFingerprint({ id: row.id, sequence: row.sequence, attempt, digest, action, stage, peers });
    const extra = Math.min(normal, BRAINSTORM_CORRECTIONS - round.corrections);
    return { context, attempt, stage, peers, normal, maximum: normal + extra, action, planId };
  }
  const deleteOpenSteps = db.prepare(`DELETE FROM issue_brainstorm_steps WHERE board_id=? AND round=?
    AND (status!='submitted' OR (?='review_saved' AND stage!='propose'))`);
  const restartRound = db.prepare(`UPDATE issue_brainstorm_rounds SET context_digest=?,stage=?,attempt=attempt+1
    WHERE board_id=? AND round=?`);
  const countCorrection = db.prepare(
    'UPDATE issue_brainstorm_rounds SET corrections=corrections+1 WHERE board_id=? AND round=?',
  );
  const saveStep = db.prepare(`INSERT INTO issue_brainstorm_steps (board_id,round,stage,peer,status,corrected,problem,post_sequence)
    VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(board_id,round,stage,peer) DO UPDATE SET
    status=excluded.status, corrected=excluded.corrected, problem=excluded.problem, post_sequence=excluded.post_sequence`);
  const setStage = db.prepare('UPDATE issue_brainstorm_rounds SET stage=? WHERE board_id=? AND round=?');
  const versionsBefore = db.prepare<[string, number], { round: number; guidance: number; version: number; candidate: string }>(`
    SELECT round,guidance_sequence AS guidance,version,candidate FROM issue_brainstorm_versions
    WHERE board_id=? AND version<? ORDER BY version DESC LIMIT 11`);
  const verdictPosts = db.prepare<[string, number], { sequence: number }>(`SELECT s.post_sequence AS sequence
    FROM issue_brainstorm_steps s JOIN issue_brainstorm_rounds r USING(board_id,round)
    WHERE s.board_id=? AND s.stage='verdict' AND s.status='submitted' AND (r.stage='complete' OR s.round=?)`);
  const failOpenSteps = db.prepare(`UPDATE issue_brainstorm_steps SET status='failed',problem=?
    WHERE board_id=? AND status IN ('working','correcting')`);

  function resume(row: BoardRow, context: RecoveryContext, action: BrainstormRecoveryDto['action'], attempt: number, planId: string) {
    const plan = preview(row, context);
    if (plan.action !== action || attempt !== plan.attempt || planId !== plan.planId) return changed();
    // A confirmed retry starts new answers, but never replenishes the round's correction budget.
    deleteOpenSteps.run(row.id, row.round, action);
    restartRound.run(context.digest, plan.stage, row.id, row.round);
  }

  function step(row: BoardRow, stage: BrainstormStage, peer: number, status: Step['status'], problem: string | null = null) {
    const round = current(row);
    if (round?.stage !== stage || (stage === 'draft' && peer !== writer(row))) return false;
    const prior = steps.all(row.id, row.round).find(s => s.stage === stage && s.peer === peer);
    if (prior?.status === 'submitted') return false;
    if (status === 'correcting') {
      if (prior?.status !== 'working' || prior.corrected || round.corrections >= BRAINSTORM_CORRECTIONS) return false;
      countCorrection.run(row.id, row.round);
    }
    saveStep.run(row.id, row.round, stage, peer, status, status === 'correcting' ? 1 : prior?.corrected ?? 0,
        problem, status === 'submitted' ? row.sequence : null);
    if (status === 'submitted' && (stage === 'draft' ||
      steps.all(row.id, row.round).filter(s => s.stage === stage && s.status === 'submitted').length === count(row))) {
      setStage.run(stage === 'propose' ? 'verdict' : stage === 'verdict' ? 'draft' : 'complete', row.id, row.round);
    }
    return true;
  }

  function history(id: string, before = Number.MAX_SAFE_INTEGER): BrainstormHistoryDto {
    const versions = versionsBefore.all(id, before);
    return {
      items: versions.slice(0, 10).map(v => {
        const idea = checkpoint.get(id, v.round)?.stage === 'complete';
        return {
          round: v.round, current: JSON.parse(v.candidate) as BrainstormCandidate, guidanceSequence: v.guidance,
          basis: idea ? 'idea' : 'draft', votes: idea ? ballot.all(id, v.round) : oldVotes.all(id, v.version, v.guidance),
        };
      }),
      nextCursor: versions.length > 10 ? versions[9]!.version : null,
    };
  }
  return {
    current, votes, progress, recovery, preview, resume, step, history,
    start(row: BoardRow, digest: string) { create.run({ ...row, digest }); },
    validVerdicts(key: RoundKey) {
      const rows = verdictPosts.all(key.id, key.round);
      return new Set(rows.map(row => row.sequence));
    },
    interrupt(id: string, problem: string) {
      failOpenSteps.run(problem, id);
    },
  };
}
