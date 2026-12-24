import type SQLite from 'better-sqlite3';
import type { LocalTurnRecord, LocalTurnStatusTransition, PieceRecord } from '../types.js';
import { MAX_LOCAL_TURN_HISTORY_ITEMS } from './constants.js';
import { agentNames, toLocalTurn, toPiece, type ClosedPr, type LocalTurnRow, type PieceRow } from './row-mappers.js';

type Assets = { agentSkills?: readonly string[] | undefined; agentScripts?: readonly string[] | undefined };

/** Reads and writes the ordered lists of pieces and local turns, which have tables of their own. */
export function createRunLists(db: SQLite.Database) {
  const checks = db.prepare<[string, string], string>(
    'SELECT text FROM run_piece_checks WHERE run_id=? AND piece_id=? ORDER BY ordinal',
  ).pluck();
  const dependencies = db.prepare<[string, string], string>(
    'SELECT depends_on_piece_id FROM run_piece_dependencies WHERE run_id=? AND piece_id=? ORDER BY ordinal',
  ).pluck();
  const insertCheck = db.prepare('INSERT INTO run_piece_checks (run_id,piece_id,ordinal,text) VALUES (?,?,?,?)');
  const insertDependency = db.prepare(
    'INSERT INTO run_piece_dependencies (run_id,piece_id,ordinal,depends_on_piece_id) VALUES (?,?,?,?)',
  );
  const closedPulls = db.prepare<[string], { piece_id: string; number: number; url: string }>(
    `SELECT c.piece_id,c.number,c.url FROM run_piece_closed_pulls c JOIN run_pieces p USING (run_id,piece_id)
    WHERE c.run_id=? ORDER BY p.ordinal,c.ordinal`,
  );
  const insertClosedPull = db.prepare(
    'INSERT INTO run_piece_closed_pulls (run_id,piece_id,ordinal,number,url) VALUES (?,?,?,?,?)',
  );
  const appendClosedPull = db.prepare<{ runId: string; pieceId: string } & ClosedPr>(
    `INSERT INTO run_piece_closed_pulls (run_id,piece_id,ordinal,number,url)
    SELECT p.run_id,p.piece_id,(SELECT coalesce(max(ordinal),0)+1 FROM run_piece_closed_pulls WHERE run_id=@runId AND piece_id=@pieceId),
      @number,@url
    FROM run_pieces p WHERE p.run_id=@runId AND p.piece_id=@pieceId
      AND NOT EXISTS (SELECT 1 FROM run_piece_closed_pulls WHERE run_id=@runId AND piece_id=@pieceId AND number=@number)`,
  );
  const statuses = db.prepare<[string], { status: string; changed_at: number; note: string | null }>(
    'SELECT status,changed_at,note FROM run_local_turn_statuses WHERE session_row_id=? ORDER BY ordinal',
  );
  const deleteStatuses = db.prepare('DELETE FROM run_local_turn_statuses WHERE session_row_id=?');
  const insertStatus = db.prepare(
    'INSERT INTO run_local_turn_statuses (session_row_id,ordinal,status,changed_at,note) VALUES (?,?,?,?,?)',
  );
  const assets = db.prepare<[string, 'skill' | 'script'], string>(
    'SELECT name FROM run_local_turn_assets WHERE session_row_id=? AND kind=? ORDER BY ordinal',
  ).pluck();
  const deleteAssets = db.prepare('DELETE FROM run_local_turn_assets WHERE session_row_id=? AND kind=?');
  const insertAsset = db.prepare('INSERT INTO run_local_turn_assets (session_row_id,kind,ordinal,name) VALUES (?,?,?,?)');

  function saveAssets(id: string, kind: 'skill' | 'script', names: readonly string[]): void {
    deleteAssets.run(id, kind);
    agentNames(names, kind === 'script').forEach((name, index) => insertAsset.run(id, kind, index + 1, name));
  }

  return {
    piece(row: PieceRow): PieceRecord {
      return toPiece(row, {
        acceptanceChecks: checks.all(row.run_id, row.piece_id), dependsOn: dependencies.all(row.run_id, row.piece_id),
      });
    },
    addPieceLists(
      runId: string, pieceId: string,
      { acceptanceChecks, dependsOn, closedPrs = [] }: Pick<PieceRecord, 'acceptanceChecks' | 'dependsOn'> & { closedPrs?: readonly ClosedPr[] },
    ): void {
      acceptanceChecks.forEach((text, index) => insertCheck.run(runId, pieceId, index + 1, text));
      dependsOn.forEach((target, index) => insertDependency.run(runId, pieceId, index + 1, target));
      closedPrs.forEach(({ number, url }, index) => insertClosedPull.run(runId, pieceId, index + 1, number, url));
    },
    /** Adds a closed pull request to a piece, unless it is there already. Returns whether it was added. */
    appendClosedPull(runId: string, pieceId: string, { number, url }: ClosedPr): boolean {
      return appendClosedPull.run({ runId, pieceId, number, url }).changes > 0;
    },
    closedPulls(runId: string): Map<string, ClosedPr[]> {
      const byPiece = Map.groupBy(closedPulls.all(runId), (row) => row.piece_id);
      return new Map([...byPiece].map(([pieceId, rows]) => [pieceId, rows.map(({ number, url }) => ({ number, url }))]));
    },
    localTurn(row: LocalTurnRow): LocalTurnRecord {
      return toLocalTurn(row, {
        statusHistory: statuses.all(row.session_row_id).map(({ status, changed_at: at, note }): LocalTurnStatusTransition =>
          note === null ? { status, at } : { status, at, note }),
        agentSkills: assets.all(row.session_row_id, 'skill'), agentScripts: assets.all(row.session_row_id, 'script'),
      });
    },
    /** Replaces only the lists that are given. */
    saveTurnLists(
      id: string, { statusHistory, agentSkills, agentScripts }: Assets & { statusHistory?: readonly LocalTurnStatusTransition[] | undefined },
    ): void {
      if (statusHistory) {
        deleteStatuses.run(id);
        statusHistory.slice(-MAX_LOCAL_TURN_HISTORY_ITEMS)
          .forEach(({ status, at, note }, index) => insertStatus.run(id, index + 1, status, at, note ?? null));
      }
      if (agentSkills) saveAssets(id, 'skill', agentSkills);
      if (agentScripts) saveAssets(id, 'script', agentScripts);
    },
  };
}

export type RunLists = ReturnType<typeof createRunLists>;