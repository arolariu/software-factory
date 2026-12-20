import type SQLite from 'better-sqlite3';
import { ApiFailure } from '../../../core/http/problems.js';
import type { LocalRepository } from './repository.js';

/** The host-specific portion of a connection. Never serialize it into the tracker or a portal DTO. */
export interface LocalBinding extends Pick<LocalRepository, 'root' | 'gitDir' | 'identity' | 'bare'> {
  connectionId: string;
  repositoryId: string;
  ownerId: string;
  generation: number;
  targetBranch: string;
  artifactBranch: string;
  head: string;
}

type BindingRow = Omit<LocalBinding, 'bare'> & { bare: number };
export interface LocalOperation {
  ownerId: string;
  requestId: string;
  repositoryId: string;
  generation: number;
  fingerprint: string;
  oldHead: string | null;
  intendedHead: string;
  result: string;
  state: 'prepared' | 'confirmed' | 'failed';
}

export function createLocalGitStore(db: SQLite.Database) {
  const find = db.prepare<[string, string], BindingRow>(`
    SELECT b.connection_id AS connectionId,b.repository_id AS repositoryId,b.user_id AS ownerId,
      b.generation,b.root,b.git_dir AS gitDir,b.fs_identity AS identity,b.bare,
      b.target_branch AS targetBranch,b.artifact_branch AS artifactBranch,b.head
    FROM local_git_bindings b
    JOIN repo_connections c ON c.id=b.connection_id AND c.user_id=b.user_id AND c.generation=b.generation
    JOIN repositories r ON r.id=c.repo_id AND r.provider='local_git' AND r.provider_repo_id=b.repository_id
    WHERE b.user_id=? AND b.connection_id=? AND c.retired_at IS NULL AND c.removal_requested_at IS NULL`);
  const save = db.prepare(`
    INSERT INTO local_git_bindings
      (connection_id,repository_id,user_id,generation,root,git_dir,fs_identity,bare,target_branch,artifact_branch,head)
    VALUES (@connectionId,@repositoryId,@ownerId,@generation,@root,@gitDir,@identity,@bare,@targetBranch,@artifactBranch,@head)
    ON CONFLICT(connection_id) DO UPDATE SET generation=excluded.generation,root=excluded.root,
      git_dir=excluded.git_dir,fs_identity=excluded.fs_identity,bare=excluded.bare,
      target_branch=excluded.target_branch,head=excluded.head
    WHERE user_id=excluded.user_id AND repository_id=excluded.repository_id
      AND artifact_branch=excluded.artifact_branch AND generation<excluded.generation`);

  const operation = db.prepare<[string, string], LocalOperation>(`
    SELECT user_id AS ownerId,request_id AS requestId,repository_id AS repositoryId,generation,
      fingerprint,old_head AS oldHead,intended_head AS intendedHead,result,state
    FROM local_git_operations WHERE user_id=? AND request_id=?`);
  const pending = db.prepare<[string, string], { requestId: string }>(
    "SELECT request_id AS requestId FROM local_git_operations WHERE user_id=? AND repository_id=? AND state='prepared'",
  );
  const prepare = db.prepare(`INSERT INTO local_git_operations
    (user_id,request_id,repository_id,generation,fingerprint,old_head,intended_head,result,state)
    VALUES (@ownerId,@requestId,@repositoryId,@generation,@fingerprint,@oldHead,@intendedHead,@result,'prepared')
    ON CONFLICT(user_id,request_id) DO UPDATE SET old_head=excluded.old_head,intended_head=excluded.intended_head,
      result=excluded.result,state='prepared' WHERE state='failed' AND fingerprint=excluded.fingerprint`);
  const fail = db.prepare(`UPDATE local_git_operations SET state='failed'
    WHERE user_id=? AND request_id=? AND intended_head=? AND state='prepared'`);
  const confirm = db.transaction((op: LocalOperation) => {
    if (!db.prepare(`UPDATE local_git_operations SET state='confirmed'
      WHERE user_id=? AND request_id=? AND intended_head=? AND state='prepared'`)
      .run(op.ownerId, op.requestId, op.intendedHead).changes) throw new ApiFailure('LOCAL_GIT_CHANGED');
    if (op.oldHead !== null && !db.prepare(`UPDATE local_git_bindings SET head=?
      WHERE user_id=? AND repository_id=? AND generation=? AND head=?`)
      .run(op.intendedHead, op.ownerId, op.repositoryId, op.generation, op.oldHead).changes) {
      throw new ApiFailure('LOCAL_GIT_CHANGED');
    }
  });
  return {
    operation: (ownerId: string, requestId: string) => operation.get(ownerId, requestId),
    pending: (ownerId: string, repositoryId: string) => pending.get(ownerId, repositoryId)?.requestId,
    prepare(op: LocalOperation) {
      if (!prepare.run(op).changes) throw new ApiFailure('REQUEST_ID_REUSED');
    },
    fail: (op: LocalOperation) => fail.run(op.ownerId, op.requestId, op.intendedHead),
    confirm: confirm.immediate,
    binding(ownerId: string, connectionId: string): LocalBinding | undefined {
      const row = find.get(ownerId, connectionId);
      return row && { ...row, bare: row.bare === 1 };
    },
    bind(binding: LocalBinding): void {
      if (!save.run({ ...binding, bare: Number(binding.bare) }).changes) {
        throw new ApiFailure('LOCAL_GIT_CHANGED');
      }
    },
  };
}

export type LocalGitStore = ReturnType<typeof createLocalGitStore>;
