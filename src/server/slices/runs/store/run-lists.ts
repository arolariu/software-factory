import type SQLite from 'better-sqlite3';
import type { LocalTurnRecord, LocalTurnStatusTransition, PieceRecord } from '../types.js';
import { MAX_LOCAL_TURN_HISTORY_ITEMS } from './constants.js';
import { agentNames, toLocalTurn, toPiece, type ClosedPr, type LocalTurnRow, type PieceRow } from './row-mappers.js';

type ListItem = { owner: string; value: string };
type Assets = { agentSkills?: readonly string[] | undefined; agentScripts?: readonly string[] | undefined };

/** Collects the values of each owner, in the order of `items`. */
function byOwner<T extends { owner: string }, V>(items: readonly T[], value: (item: T) => V): (owner: string) => V[] {
  const lists = new Map<string, V[]>();
  for (const item of items) {
    const list = lists.get(item.owner);
    if (list) list.push(value(item));
    else lists.set(item.owner, [value(item)]);
  }
  return (owner) => lists.get(owner) ?? [];
}

/** Reads something once for each run in `rows`. */
function perRun<T>(rows: readonly { run_id: string }[], read: (runId: string) => T): (row: { run_id: string }) => T {
  const lists = new Map([...new Set(rows.map(({ run_id }) => run_id))].map((runId) => [runId, read(runId)]));
  return ({ run_id }) => lists.get(run_id)!;
}

/** Reads and writes the ordered lists of pieces and local turns, which have tables of their own. */
export function createRunLists(db: SQLite.Database) {
  // A run's lists are read together: one query for each piece or turn makes opening a run noticeably slower.
  const checks = db.prepare<[string], ListItem>(
    'SELECT piece_id AS owner,text AS value FROM run_piece_checks WHERE run_id=? ORDER BY piece_id,ordinal',
  );
  const dependencies = db.prepare<[string], ListItem>(
    'SELECT piece_id AS owner,depends_on_piece_id AS value FROM run_piece_dependencies WHERE run_id=? ORDER BY piece_id,ordinal',
  );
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
  const turnsOfRun = 'session_row_id IN (SELECT session_row_id FROM run_local_turns WHERE run_id=?)';
  const statuses = db.prepare<[string], { owner: string; status: string; changed_at: number; note: string | null }>(
    `SELECT session_row_id AS owner,status,changed_at,note FROM run_local_turn_statuses WHERE ${turnsOfRun} ORDER BY session_row_id,ordinal`,
  );
  const deleteStatuses = db.prepare('DELETE FROM run_local_turn_statuses WHERE session_row_id=?');
  const insertStatus = db.prepare(
    'INSERT INTO run_local_turn_statuses (session_row_id,ordinal,status,changed_at,note) VALUES (?,?,?,?,?)',
  );
  const assets = db.prepare<[string], ListItem & { kind: 'skill' | 'script' }>(
    `SELECT session_row_id AS owner,kind,name AS value FROM run_local_turn_assets WHERE ${turnsOfRun} ORDER BY session_row_id,kind,ordinal`,
  );
  const deleteAssets = db.prepare('DELETE FROM run_local_turn_assets WHERE session_row_id=? AND kind=?');
  const insertAsset = db.prepare('INSERT INTO run_local_turn_assets (session_row_id,kind,ordinal,name) VALUES (?,?,?,?)');

  function saveAssets(id: string, kind: 'skill' | 'script', names: readonly string[]): void {
    deleteAssets.run(id, kind);
    agentNames(names, kind === 'script').forEach((name, index) => insertAsset.run(id, kind, index + 1, name));
  }

  return {
    /** Adds their lists to pieces of any runs, and keeps the order of `rows`. */
    pieces(rows: readonly PieceRow[]): PieceRecord[] {
      const lists = perRun(rows, (runId) => ({
        checks: byOwner(checks.all(runId), ({ value }) => value), dependencies: byOwner(dependencies.all(runId), ({ value }) => value),
      }));
      return rows.map((row) => toPiece(row, {
        acceptanceChecks: lists(row).checks(row.piece_id), dependsOn: lists(row).dependencies(row.piece_id),
      }));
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
    /** Adds their lists to local turns of any runs, and keeps the order of `rows`. */
    localTurns(rows: readonly LocalTurnRow[]): LocalTurnRecord[] {
      const lists = perRun(rows, (runId) => {
        const names = assets.all(runId);
        const named = (kind: 'skill' | 'script') => byOwner(names.filter((item) => item.kind === kind), ({ value }) => value);
        return {
          history: byOwner(statuses.all(runId), ({ status, changed_at: at, note }): LocalTurnStatusTransition =>
            note === null ? { status, at } : { status, at, note }),
          skills: named('skill'), scripts: named('script'),
        };
      });
      return rows.map((row) => {
        const { history, skills, scripts } = lists(row);
        const id = row.session_row_id;
        return toLocalTurn(row, { statusHistory: history(id), agentSkills: skills(id), agentScripts: scripts(id) });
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