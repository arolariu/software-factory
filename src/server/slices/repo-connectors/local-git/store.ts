import type SQLite from 'better-sqlite3';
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

  return {
    binding(ownerId: string, connectionId: string): LocalBinding | undefined {
      const row = find.get(ownerId, connectionId);
      return row && { ...row, bare: row.bare === 1 };
    },
    bind(binding: LocalBinding): void {
      if (!save.run({ ...binding, bare: Number(binding.bare) }).changes) {
        throw new Error('Local repository binding conflict.');
      }
    },
  };
}

export type LocalGitStore = ReturnType<typeof createLocalGitStore>;
