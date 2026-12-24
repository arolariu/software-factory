import type SQLite from 'better-sqlite3';

interface OldRound {
  proposals?: readonly number[];
  draft?: { title: string; body: string; labels: string[] };
  votes?: readonly number[];
  state?: 'discussing' | 'paused' | 'ready';
}
interface BoardRow { roster: string; sequence: number; guidance: number; round: number; remaining: number; version: number }

/** Adds a round to a board as builds before checkpoints saved it: with votes on the draft, but no checkpoint or steps. */
export function addOldRound(db: SQLite.Database, id: string, { proposals = [], draft, votes = [], state = 'discussing' }: OldRound) {
  const board = db.prepare<[string], BoardRow>(`SELECT roster,sequence,guidance_sequence AS guidance,round,remaining,version
    FROM issue_brainstorms WHERE id=?`).get(id)!;
  const round = board.round + 1;
  let { sequence, version } = board;
  sequence++;
  const insertPost = db.prepare('INSERT INTO issue_brainstorm_posts VALUES (?,?,?,?,?,?,?,1)');
  const post = (kind: string, peer: number, text: string) => insertPost.run(id, ++sequence, round, peer, version || null, kind, text);
  for (const peer of proposals) post('proposal', peer, 'Agree on v2');
  if (draft) {
    version++;
    db.prepare('INSERT INTO issue_brainstorm_versions VALUES (?,?,?,?,?,?)')
      .run(id, version, round, board.guidance, JSON.stringify({ ...draft, version, summary: 'Old draft' }), `digest-${version}`);
    post('revision', 1, 'Old draft');
  }
  for (const peer of votes) {
    db.prepare("INSERT INTO issue_brainstorm_votes VALUES (?,?,?,?,'agree','Checked')").run(id, version, board.guidance, peer);
    post('agree', peer, 'Checked');
  }
  const answered = new Set([...proposals, ...votes, ...(draft ? [1] : [])]);
  const roster = (JSON.parse(board.roster) as { peer: number; usageIncomplete: boolean }[])
    .map((member) => ({ ...member, usageIncomplete: member.usageIncomplete || answered.has(member.peer) }));
  db.prepare('UPDATE issue_brainstorms SET roster=?,sequence=?,round=?,remaining=?,version=?,state=?,problem=? WHERE id=?')
    .run(JSON.stringify(roster), state === 'paused' ? sequence + 1 : sequence, round, board.remaining - 1, version, state,
      state === 'paused' ? 'DRAFT_TIMEOUT' : null, id);
}

/**
 * Gives unfinished old rounds the checkpoint that the upgrade to v56 gave them: an empty context digest, which matches
 * no repository, and their saved proposals as steps. A round with a draft or with later guidance stays as it is.
 */
export function checkpointOldRounds(db: SQLite.Database): void {
  db.exec(`
    INSERT INTO issue_brainstorm_rounds (board_id, round, guidance_sequence, base_version, context_digest, stage)
      SELECT b.id, b.round, b.guidance_sequence, b.version, '', 'propose' FROM issue_brainstorms b
      WHERE b.state IN ('paused', 'discussing', 'archived') AND b.round > 0
        AND NOT EXISTS (SELECT 1 FROM issue_brainstorm_rounds r WHERE r.board_id = b.id AND r.round = b.round)
        AND NOT EXISTS (SELECT 1 FROM issue_brainstorm_versions v WHERE v.board_id = b.id AND v.round = b.round)
        AND NOT EXISTS (SELECT 1 FROM issue_brainstorm_posts p
          WHERE p.board_id = b.id AND p.round = b.round AND p.kind = 'guidance');
    INSERT INTO issue_brainstorm_steps (board_id, round, stage, peer, status, post_sequence)
      SELECT r.board_id, r.round, 'propose', p.peer, 'submitted', max(p.sequence)
      FROM issue_brainstorm_rounds r JOIN issue_brainstorm_posts p ON p.board_id = r.board_id AND p.round = r.round
      WHERE r.context_digest = '' AND p.kind = 'proposal' AND p.sequence > r.guidance_sequence
      GROUP BY r.board_id, r.round, p.peer;
    UPDATE issue_brainstorm_rounds AS r SET stage = 'verdict' WHERE context_digest = ''
      AND (SELECT count(*) FROM issue_brainstorm_steps s WHERE s.board_id = r.board_id AND s.round = r.round)
        = (SELECT json_array_length(b.roster) FROM issue_brainstorms b WHERE b.id = r.board_id);
  `);
}
