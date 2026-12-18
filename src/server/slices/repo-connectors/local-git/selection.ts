import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { basename, join } from 'node:path';
import type SQLite from 'better-sqlite3';
import { ARTIFACT_BRANCH_PREFIX, artifactBranchName, sanitizeOwnerAlias } from '../../../../shared/slices/artifacts/manifest.js';
import type { InspectLocalDto, LocalInspectionDto } from '../../../../shared/slices/repo-connectors/local-git.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { hasCurrentSchema } from '../../../core/persistence/migrations.js';
import { openDatabase } from '../../../core/persistence/open.js';
import { createLocalConnectionRecords } from '../../identity/module.js';
import { assertInstanceOwner } from '../../settings/module.js';
import { gitText } from './git.js';
import { inspectLocalRepository, verifyTarget } from './repository.js';

const selectionLifetime = 10 * 60_000;

/** Only a trusted host action stages an exact directory; the browser sees opaque selection IDs. */
export function createLocalSelections(db: SQLite.Database, dataDir: string, now = Date.now) {
  const records = createLocalConnectionRecords(db);
  const selections = db.prepare<[string, number], { id: string; label: string; expiresAt: number }>(
    'SELECT id,label,expires_at AS expiresAt FROM local_git_selections WHERE user_id=? AND expires_at>? ORDER BY expires_at DESC',
  );
  const selected = db.prepare<[string, string, number], { label: string; root: string; fs_identity: string }>(
    'SELECT label,root,fs_identity FROM local_git_selections WHERE id=? AND user_id=? AND expires_at>?',
  );
  const sweep = db.prepare('DELETE FROM local_git_selections WHERE expires_at<=?');
  async function resolve(ownerId: string, input: InspectLocalDto) {
    const item = selected.get(input.selectionId, ownerId, now());
    if (!item) throw new ApiFailure('NOT_FOUND');
    const repo = await inspectLocalRepository(item.root, dataDir);
    if (repo.identity !== item.fs_identity) throw new ApiFailure('LOCAL_GIT_CHANGED');
    const branches = repo.branches.filter((name) => !name.startsWith(ARTIFACT_BRANCH_PREFIX));
    if (input.targetBranch && !branches.includes(input.targetBranch)) throw new ApiFailure('INVALID_REQUEST');
    const target = input.targetBranch ?? (repo.suggestedBranch && branches.includes(repo.suggestedBranch) ? repo.suggestedBranch : null);
    const targetSha = target && await verifyTarget(repo, target);
    const refs = await gitText(repo.root, [
      'for-each-ref', '--format=%(refname:strip=2)%00%(objectname)', `refs/heads/${ARTIFACT_BRANCH_PREFIX}*`,
    ]);
    if (refs.includes('\n')) throw new ApiFailure('ARTIFACT_BRANCH_DRIFTED');
    const [artifactBranch, head] = refs.split('\0');
    const alias = sanitizeOwnerAlias(records.owner(ownerId).login ?? '');
    const preview: LocalInspectionDto = {
      label: item.label, bare: repo.bare, branches, suggestedBranch: target,
      artifactBranch: artifactBranch || (alias && artifactBranchName(alias)),
      targetSha, artifactHead: head ?? null,
    };
    return { repo, preview, artifactBranch: artifactBranch || null };
  }

  return {
    async stageLocalSelection(ownerId: string, directory: string): Promise<string> {
      const repo = await inspectLocalRepository(directory, dataDir);
      const id = randomUUID();
      const label = basename(repo.root).replace(/[\p{C}]/gu, '').trim().slice(0, 255);
      if (!label) throw new ApiFailure('LOCAL_GIT_UNSAFE');
      sweep.run(now());
      db.prepare('INSERT INTO local_git_selections(id,user_id,root,fs_identity,label,expires_at) VALUES (?,?,?,?,?,?)')
        .run(id, ownerId, repo.root, repo.identity, label, now() + selectionLifetime);
      return id;
    },
    list(ownerId: string) {
      sweep.run(now());
      return selections.all(ownerId, now());
    },
    resolve,
    consume(ownerId: string, id: string) {
      if (!db.prepare('DELETE FROM local_git_selections WHERE id=? AND user_id=? AND expires_at>?')
        .run(id, ownerId, now()).changes) throw new ApiFailure('NOT_FOUND');
    },
  };
}

/** Interactive counterpart to the native folder picker for a running server or container. */
export async function registerLocalRepository(dataDir: string, directory: string): Promise<void> {
  const file = join(dataDir, 'factory.sqlite');
  if (!existsSync(file)) throw new ApiFailure('LOCAL_GIT_UNAVAILABLE');
  const db = openDatabase(file);
  try {
    if (!hasCurrentSchema(db)) throw new ApiFailure('LOCAL_GIT_UNAVAILABLE');
    const owner = db.prepare<[], { id: string }>(`SELECT i.user_id AS id FROM management_owner o
      JOIN identities i ON i.provider=o.provider AND i.issuer='portal:'||o.host AND i.subject=o.subject`).get();
    if (!owner) throw new ApiFailure('AUTH_REQUIRED');
    assertInstanceOwner(db, owner);
    await createLocalSelections(db, dataDir).stageLocalSelection(owner.id, directory);
  } finally {
    db.close();
  }
}
