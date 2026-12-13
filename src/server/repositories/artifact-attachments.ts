import { createHash } from 'node:crypto';
import Value from 'typebox/value';
import {
  ATTACHMENT_DIRECTORY,
  ATTACHMENT_MAX_BYTES,
  AttachmentUploadResponse,
  AttachmentUploadRequest,
  AttachmentValidationError,
  attachmentMimeTypes,
  createAttachmentPath,
  type AttachmentMimeType,
  type AttachmentUploadRequest as UploadInput,
  type AttachmentUploadResponse as AttachmentUploadReceipt,
} from '../../shared/attachments.js';
import { ApiFailure } from '../http/problems.js';
import type { Requester } from '../http/portal-modules.js';
import {
  ArtifactRequestIdReuseError,
  type ArtifactEffect,
  type ArtifactEffectStore,
} from './artifact-effects.js';
import type { ArtifactGitHubService } from './artifact-github.js';
import { validateAttachmentImage } from './attachment-image-validation.js';
import type { RepositoryAccess } from './provider.js';

export interface ArtifactAttachmentServiceOptions {
  artifacts: Pick<
    ArtifactGitHubService,
    'putArtifact' | 'readArtifactBlob' | 'recheckEffect' | 'abandonEffect' | 'abandonAttachmentBatch'
  >;
  effects: Pick<ArtifactEffectStore, 'get' | 'findByKey'>;
  resolveConnection?: (requester: Requester, connectionId: string) => RepositoryAccess | undefined;
}

export interface ArtifactAttachmentService {
  upload(requester: Requester, connectionId: string, input: UploadInput): Promise<AttachmentUploadReceipt>;
  recheck(requester: Requester, connectionId: string, attachmentId: string): Promise<AttachmentUploadReceipt>;
  cancel(requester: Requester, connectionId: string, attachmentId: string): Promise<void>;
  abandonBatch(requester: Requester, connectionId: string, batchId: string): Promise<void>;
  preview(requester: Requester, connectionId: string, attachmentId: string):
    Promise<{ bytes: Buffer; mimeType: AttachmentMimeType }>;
  resolveReceipts(
    requester: Requester,
    connectionId: string,
    batchId: string | null,
    receiptIds: readonly string[],
  ): {
    attachmentReceipts: AttachmentUploadReceipt[];
    unavailableAttachmentReceiptIds: string[];
  };
}

const maxBase64Length = Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4;
const attachmentPathPattern = new RegExp(
  `^${ATTACHMENT_DIRECTORY}/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\\.[a-z]+$`,
);

const sha40 = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{40}$/.test(value);
const sha256Hex = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
const pathEncode = (path: string) => path.split('/').map(encodeURIComponent).join('/');
const isAttachmentMimeType = (value: string): value is AttachmentMimeType =>
  attachmentMimeTypes.includes(value as AttachmentMimeType);

function isValidAttachmentPath(repositoryPath: string, mimeType: AttachmentMimeType): boolean {
  const match = attachmentPathPattern.exec(repositoryPath);
  return match !== null && createAttachmentPath(match[1]!, mimeType) === repositoryPath;
}

// Derive a stable RFC 4122 v5-shaped UUID per idempotency key so concurrent retries
// before effects.reserve() converge on the exact same repositoryPath.
function deterministicAttachmentUuid(
  userId: string,
  connectionId: string,
  batchId: string,
  requestId: string,
): string {
  const hash = createHash('sha256');
  for (const part of ['artifact-attachment-v1', userId, connectionId, batchId, requestId]) {
    const encoded = Buffer.from(part, 'utf8');
    const len = Buffer.alloc(4);
    len.writeUInt32BE(encoded.length, 0);
    hash.update(len).update(encoded);
  }
  const bytes = hash.digest().subarray(0, 16);
  bytes[6] = (bytes[6]! & 0x0f) | 0x50;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

function validateUploadInput(input: UploadInput): Buffer {
  if (input && typeof input === 'object' && !Array.isArray(input)) {
    if (typeof input.mimeType === 'string' && !isAttachmentMimeType(input.mimeType)) {
      throw new ApiFailure('ATTACHMENT_UNSUPPORTED_TYPE');
    }
    if (
      typeof input.contentBase64 === 'string' &&
      input.contentBase64.length > maxBase64Length &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(input.contentBase64)
    ) {
      throw new ApiFailure('ATTACHMENT_TOO_LARGE');
    }
  }
  if (!Value.Check(AttachmentUploadRequest, input)) throw new ApiFailure('INVALID_REQUEST');
  const bytes = Buffer.from(input.contentBase64, 'base64');
  if (bytes.toString('base64') !== input.contentBase64) throw new ApiFailure('INVALID_REQUEST');
  return bytes;
}

function toReceipt(effect: ArtifactEffect, connection: RepositoryAccess): AttachmentUploadReceipt {
  if (
    effect.namespace !== 'attachments' ||
    effect.operation !== 'put_artifact' ||
    effect.state !== 'confirmed' ||
    !sha40(effect.commitSha) ||
    !isAttachmentMimeType(effect.mimeType) ||
    !isValidAttachmentPath(effect.repositoryPath, effect.mimeType)
  ) {
    throw new Error('Invalid attachment receipt');
  }
  const { host, scope, name } = connection.target;
  const receipt = {
    id: effect.id,
    url: `https://${host}/${encodeURIComponent(scope)}/${encodeURIComponent(name)}/raw/${effect.commitSha}/${pathEncode(effect.repositoryPath)}`,
    previewUrl: `/api/connections/${encodeURIComponent(effect.connectionId)}/attachments/${encodeURIComponent(effect.id)}/preview`,
    mimeType: effect.mimeType,
    sizeBytes: effect.sizeBytes,
    displayName: effect.displayName,
  };
  if (!Value.Check(AttachmentUploadResponse, receipt)) throw new Error('Invalid attachment receipt');
  return receipt;
}

export function createArtifactAttachmentService({
  artifacts,
  effects,
  resolveConnection,
}: ArtifactAttachmentServiceOptions): ArtifactAttachmentService {
  function ownedAttachment(requester: Requester, connectionId: string, effectId: string): ArtifactEffect {
    const effect = effects.get(effectId);
    if (
      !effect ||
      effect.userId !== requester.id ||
      effect.connectionId !== connectionId ||
      effect.namespace !== 'attachments'
    ) {
      throw new ApiFailure('NOT_FOUND');
    }
    return effect;
  }

  async function uploadImpl(
    requester: Requester,
    connectionId: string,
    input: UploadInput,
  ): Promise<AttachmentUploadReceipt> {
    const bytes = validateUploadInput(input);
    const valid = await validateAttachmentImage(bytes, input.mimeType);

    const existing = effects.findByKey(
      requester.id,
      connectionId,
      input.batchId,
      'put_artifact',
      input.requestId,
    );
    const repositoryPath = existing?.namespace === 'attachments'
      ? existing.repositoryPath
      : createAttachmentPath(
        deterministicAttachmentUuid(requester.id, connectionId, input.batchId, input.requestId),
        valid.mimeType,
      );

    const { effect, connection } = await artifacts.putArtifact(requester, connectionId, {
      scopeId: input.batchId,
      namespace: 'attachments',
      requestId: input.requestId,
      repositoryPath,
      displayName: input.displayName,
      mimeType: valid.mimeType,
      bytes,
      commitMessage: 'Add work-item attachment',
      enforceAttachmentBatchLimit: true,
    });
    return toReceipt(effect, connection);
  }

  async function upload(
    requester: Requester,
    connectionId: string,
    input: UploadInput,
  ): Promise<AttachmentUploadReceipt> {
    try {
      return await uploadImpl(requester, connectionId, input);
    } catch (error) {
      if (error instanceof AttachmentValidationError) throw new ApiFailure(error.code);
      if (error instanceof ArtifactRequestIdReuseError) {
        throw new ApiFailure('REQUEST_ID_REUSED', undefined, undefined, error.effectId);
      }
      throw error;
    }
  }

  async function recheck(
    requester: Requester,
    connectionId: string,
    attachmentId: string,
  ): Promise<AttachmentUploadReceipt> {
    ownedAttachment(requester, connectionId, attachmentId);
    const { effect, connection } = await artifacts.recheckEffect(requester, connectionId, attachmentId);
    return toReceipt(effect, connection);
  }

  async function cancel(requester: Requester, connectionId: string, attachmentId: string): Promise<void> {
    ownedAttachment(requester, connectionId, attachmentId);
    await artifacts.abandonEffect(requester, connectionId, attachmentId);
  }

  async function preview(
    requester: Requester,
    connectionId: string,
    attachmentId: string,
  ): Promise<{ bytes: Buffer; mimeType: AttachmentMimeType }> {
    const effect = ownedAttachment(requester, connectionId, attachmentId);
    if (
      effect.state !== 'confirmed' ||
      !isAttachmentMimeType(effect.mimeType) ||
      !isValidAttachmentPath(effect.repositoryPath, effect.mimeType) ||
      !sha40(effect.commitSha) ||
      !sha40(effect.blobSha) ||
      !Number.isSafeInteger(effect.sizeBytes) ||
      effect.sizeBytes < 1 ||
      effect.sizeBytes > ATTACHMENT_MAX_BYTES ||
      !/^[a-f0-9]{64}$/.test(effect.contentDigest)
    ) {
      throw new ApiFailure('NOT_FOUND');
    }

    const bytes = await artifacts.readArtifactBlob(requester, connectionId, effect);
    if (bytes.length !== effect.sizeBytes || sha256Hex(bytes) !== effect.contentDigest) {
      throw new ApiFailure('PROVIDER_ERROR', undefined, undefined, effect.id);
    }
    try {
      const valid = await validateAttachmentImage(bytes, effect.mimeType);
      return { bytes, mimeType: valid.mimeType };
    } catch (error) {
      if (error instanceof AttachmentValidationError) {
        throw new ApiFailure('PROVIDER_ERROR', undefined, undefined, effect.id);
      }
      throw error;
    }
  }

  async function abandonBatch(requester: Requester, connectionId: string, batchId: string): Promise<void> {
    await artifacts.abandonAttachmentBatch(requester, connectionId, batchId);
  }

  function resolveReceipts(
    requester: Requester,
    connectionId: string,
    batchId: string | null,
    receiptIds: readonly string[],
  ): {
    attachmentReceipts: AttachmentUploadReceipt[];
    unavailableAttachmentReceiptIds: string[];
  } {
    const connection = resolveConnection?.(requester, connectionId);
    if (!connection) throw new ApiFailure('NOT_FOUND');
    const attachmentReceipts: AttachmentUploadReceipt[] = [];
    const unavailableAttachmentReceiptIds: string[] = [];
    for (const id of receiptIds) {
      const effect = effects.get(id);
      if (
        !effect ||
        batchId === null ||
        effect.userId !== requester.id ||
        effect.connectionId !== connectionId ||
        effect.scopeId !== batchId ||
        effect.namespace !== 'attachments' ||
        effect.operation !== 'put_artifact' ||
        effect.state !== 'confirmed' ||
        effect.host !== connection.target.host
      ) {
        unavailableAttachmentReceiptIds.push(id);
        continue;
      }
      try {
        attachmentReceipts.push(toReceipt(effect, connection));
      } catch {
        unavailableAttachmentReceiptIds.push(id);
      }
    }
    return { attachmentReceipts, unavailableAttachmentReceiptIds };
  }

  return { upload, recheck, cancel, preview, abandonBatch, resolveReceipts };
}
