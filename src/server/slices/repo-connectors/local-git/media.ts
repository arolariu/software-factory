import { createHash } from 'node:crypto';
import type SQLite from 'better-sqlite3';
import type { Requester } from '../../../../shared/core/types.js';
import { ATTACHMENT_MAX_BYTES, detectAttachmentMimeTypePreflight } from '../../../../shared/slices/artifacts/attachments.js';
import { ApiFailure } from '../../../core/http/problems.js';
import {
  createArtifactEffectStore, validateAttachmentImage, type ArtifactEffect, type ArtifactMediaPort,
} from '../../artifacts/module.js';
import { gitBytes } from './git.js';
import { isAncestor, objectId } from './refs.js';
import type { LocalBinding } from './store.js';
import { trackerPaths, type LocalTracker } from './tracker.js';

export function createLocalMedia(
  db: SQLite.Database,
  resolve: (id: string, owner: Requester) => LocalBinding,
  tracker: (binding: LocalBinding) => LocalTracker,
) {
  const effects = createArtifactEffectStore(db);
  const find = db.prepare<[string, string], { id: string }>(
    'SELECT connection_id AS id FROM local_git_bindings WHERE user_id=? AND repository_id=?',
  );
  const connection = (binding: LocalBinding) => ({
    repositoryId: binding.repositoryId,
    target: { host: 'local', scope: binding.repositoryId, name: 'local', project: null },
  });

  async function read(binding: LocalBinding, commit: string, blob: string, digest: string, path?: string) {
    const head = await tracker(binding).currentHead();
    if (!objectId.test(commit) || !objectId.test(blob) || !(await isAncestor(binding, commit, head))) {
      throw new ApiFailure('NOT_FOUND');
    }
    const paths = await trackerPaths(binding, commit);
    if (![...paths].some(([name, sha]) => sha === blob && (path === undefined || path === name) &&
      (name.startsWith('attachments/') || name.startsWith('jobs/')))) throw new ApiFailure('NOT_FOUND');
    const bytes = await gitBytes(binding.root, ['cat-file', 'blob', blob], { limit: ATTACHMENT_MAX_BYTES });
    if (createHash('sha256').update(bytes).digest('hex') !== digest) throw new ApiFailure('PROVIDER_ERROR');
    return bytes;
  }

  async function confirm(binding: LocalBinding, effect: ArtifactEffect, head: string) {
    const blob = (await trackerPaths(binding, head)).get(effect.repositoryPath);
    if (!blob) throw new ApiFailure('ATTACHMENT_UNCERTAIN');
    await read(binding, head, blob, effect.contentDigest, effect.repositoryPath);
    const confirmed = effects.confirm(effect.id, {
      kind: 'path_confirmed', providerRef: head, path: effect.repositoryPath, blobSha: blob, commitSha: head,
      observedAt: Date.now(),
    });
    if (!confirmed) throw new ApiFailure('ATTACHMENT_UNCERTAIN');
    return { connection: connection(binding), effect: confirmed };
  }

  const media: ArtifactMediaPort = {
    async putArtifact(owner, id, input) {
      const binding = resolve(id, owner);
      if (input.namespace !== 'attachments' && input.namespace !== 'jobs') throw new ApiFailure('INVALID_REQUEST');
      const digest = createHash('sha256').update(input.bytes).digest('hex');
      const effect = effects.reserve({
        userId: owner.id, connectionId: id, host: 'local', branchName: binding.artifactBranch,
        operation: 'put_artifact', scopeId: input.scopeId, namespace: input.namespace, requestId: input.requestId,
        repositoryPath: input.repositoryPath, mimeType: input.mimeType, contentDigest: digest,
        displayName: input.displayName, sizeBytes: input.bytes.length,
      });
      if (effect.state === 'confirmed') return { effect, connection: connection(binding) };
      if (effect.state === 'uncertain') return media.recheckEffect(owner, id, effect.id);
      if (!effects.begin(effect.id)) throw new ApiFailure('ATTACHMENT_UNCERTAIN');
      try {
        const { head } = await tracker(binding).write(`media:${effect.id}`, [effect.repositoryPath, digest], async () => ({
          entries: [{ path: effect.repositoryPath, bytes: input.bytes }], value: effect.repositoryPath,
        }));
        return await confirm(binding, effect, head);
      } catch (error) {
        effects.uncertain(effect.id, { kind: 'provider_unavailable', providerRef: null, path: effect.repositoryPath,
          blobSha: null, commitSha: null, observedAt: Date.now() });
        throw error;
      }
    },
    async readArtifactBlob(owner, id, effect) {
      if (!effect.commitSha || !effect.blobSha || effect.connectionId !== id || effect.userId !== owner.id) {
        throw new ApiFailure('NOT_FOUND');
      }
      return read(resolve(id, owner), effect.commitSha, effect.blobSha, effect.contentDigest, effect.repositoryPath);
    },
    async recheckEffect(owner, id, key) {
      const binding = resolve(id, owner);
      const effect = effects.get(key);
      if (!effect || effect.connectionId !== id || effect.userId !== owner.id) throw new ApiFailure('NOT_FOUND');
      if (effect.state === 'confirmed') return { connection: connection(binding), effect };
      return confirm(binding, effect, await tracker(binding).currentHead());
    },
    async abandonEffect(owner, id, key) {
      resolve(id, owner);
      const effect = effects.get(key);
      if (effect?.connectionId !== id || effect.userId !== owner.id) throw new ApiFailure('NOT_FOUND');
      if (!effects.abandon(key)) throw new ApiFailure('ATTACHMENT_CONFLICT');
    },
    async abandonAttachmentBatch(owner, id, key) {
      resolve(id, owner);
      effects.abandonAttachmentBatch(owner.id, id, key);
    },
  };

  async function image(owner: Requester, repositoryId: string, commit: string, blob: string, file: string) {
    const row = find.get(owner.id, repositoryId);
    if (!row) throw new ApiFailure('NOT_FOUND');
    const bytes = await read(resolve(row.id, owner), commit, blob, file.split('.')[0]!);
    const mime = detectAttachmentMimeTypePreflight(bytes);
    if (!mime) throw new ApiFailure('ATTACHMENT_INVALID_IMAGE');
    await validateAttachmentImage(bytes, mime);
    return { bytes, mime };
  }
  return { media, image, effects };
}
