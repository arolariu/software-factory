import Type, { type Static } from 'typebox';
import { id, strictObject } from '../../core/schemas.js';
import {
  ATTACHMENT_DIRECTORY,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_MAX_DISPLAY_NAME,
  ATTACHMENT_MIME_TYPES,
} from './constants.js';
import { assertArtifactPath } from './manifest.js';

export {
  ATTACHMENT_DIRECTORY,
  ATTACHMENT_MAX_BYTES,
  ATTACHMENT_MAX_COUNT,
  ATTACHMENT_MAX_DISPLAY_NAME,
};

/** Supported raster image MIME types accepted for uploaded attachments. */
export const attachmentMimeTypes = ATTACHMENT_MIME_TYPES;
export type AttachmentMimeType = (typeof attachmentMimeTypes)[number];

const extensions: Record<AttachmentMimeType, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
};

const mime = Type.Enum(attachmentMimeTypes);
const boundedBase64 = Type.String({
  minLength: 4,
  maxLength: Math.ceil(ATTACHMENT_MAX_BYTES / 3) * 4,
  pattern: '^[A-Za-z0-9+/]+={0,2}$',
});

/** Request payload for `POST /api/connections/:id/attachments`. */
export const AttachmentUploadRequest = strictObject({
  requestId: id,
  batchId: id,
  displayName: Type.String({ minLength: 1, maxLength: 255, pattern: '^[^\\u0000-\\u001f\\u007f]*$' }),
  mimeType: mime,
  contentBase64: boundedBase64,
});
export type AttachmentUploadRequest = Static<typeof AttachmentUploadRequest>;

export const localImagePattern = /^\/api\/connectors\/local\/attachments\/[0-9a-f-]{36}\/[0-9a-f]{40}\/[0-9a-f]{40}\/[0-9a-f]{64}\.(?:png|jpg|jpeg|webp|gif)$/;

/** Receipt payload returned by `POST /api/connections/:id/attachments` and `/recheck`. */
export const AttachmentUploadResponse = strictObject({
  id,
  url: Type.Union([Type.String({
    format: 'uri',
    maxLength: 4096,
    pattern: '^https://[^\\s/@\\\\?#]+(?:/[^\\s\\\\?#]+)+/raw/[0-9a-f]{40,64}/[^\\s\\\\?#]+$',
  }), Type.String({ pattern: localImagePattern.source })]),
  previewUrl: Type.String({ minLength: 1, maxLength: 4096, pattern: '^/(?!/)[^\\s\\\\?#]*$' }),
  mimeType: mime,
  sizeBytes: Type.Integer({ minimum: 1, maximum: ATTACHMENT_MAX_BYTES }),
  displayName: Type.String({ minLength: 1, maxLength: ATTACHMENT_MAX_DISPLAY_NAME }),
});
export type AttachmentUploadResponse = Static<typeof AttachmentUploadResponse>;

/** Machine-readable validation error codes raised when preflighting or decoding an attachment image. */
export type AttachmentValidationCode =
  | 'ATTACHMENT_TOO_LARGE'
  | 'ATTACHMENT_UNSUPPORTED_TYPE'
  | 'ATTACHMENT_TYPE_MISMATCH'
  | 'ATTACHMENT_INVALID_IMAGE'
  | 'ATTACHMENT_COUNT_EXCEEDED';

/** Domain error carrying a deterministic {@link AttachmentValidationCode}. */
export class AttachmentValidationError extends Error {
  readonly code: AttachmentValidationCode;

  constructor(code: AttachmentValidationCode) {
    super(code);
    this.name = 'AttachmentValidationError';
    this.code = code;
  }
}

function has(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return bytes.length >= offset + expected.length && expected.every((value, index) => bytes[offset + index] === value);
}

function uint32(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! * 0x1000000 + bytes[offset + 1]! * 0x10000 +
    bytes[offset + 2]! * 0x100 + bytes[offset + 3]!;
}

function uint32Le(bytes: Uint8Array, offset: number): number {
  return bytes[offset]! + bytes[offset + 1]! * 0x100 +
    bytes[offset + 2]! * 0x10000 + bytes[offset + 3]! * 0x1000000;
}

function skipGifSubBlocks(bytes: Uint8Array, offset: number): number | undefined {
  while (offset < bytes.length) {
    const length = bytes[offset]!;
    offset += 1;
    if (length === 0) return offset;
    if (offset + length > bytes.length) return undefined;
    offset += length;
  }
  return undefined;
}

/** Inspects container headers and chunk/marker framing of `bytes` to detect a supported raster image MIME type. */
export function detectAttachmentMimeTypePreflight(bytes: Uint8Array): AttachmentMimeType | undefined {
  if (has(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    if (bytes.length < 33 || uint32(bytes, 8) !== 13 || !has(bytes, 12, [0x49, 0x48, 0x44, 0x52]) ||
      uint32(bytes, 16) === 0 || uint32(bytes, 20) === 0) return undefined;
    let sawImageData = false;
    for (let offset = 8; offset <= bytes.length - 12;) {
      const length = uint32(bytes, offset);
      if (length > bytes.length - offset - 12) return undefined;
      const end = offset + 12 + length;
      if (has(bytes, offset + 4, [0x49, 0x44, 0x41, 0x54])) {
        if (length > 0) sawImageData = true;
      }
      if (has(bytes, offset + 4, [0x49, 0x45, 0x4e, 0x44])) {
        return sawImageData && length === 0 && end === bytes.length ? 'image/png' : undefined;
      }
      offset = end;
    }
    return undefined;
  }
  if (has(bytes, 0, [0xff, 0xd8]) && bytes.length >= 11 && has(bytes, bytes.length - 2, [0xff, 0xd9])) {
    let offset = 2;
    let sawFrame = false;
    let sawScan = false;
    while (offset < bytes.length - 2) {
      if (bytes[offset] !== 0xff) return undefined;
      while (bytes[offset] === 0xff) offset += 1;
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0xd9) return undefined;
      if (marker === 0xda) {
        if (offset + 2 > bytes.length - 2) return undefined;
        const length = bytes[offset]! * 0x100 + bytes[offset + 1]!;
        if (length < 2 || offset + length > bytes.length - 2) return undefined;
        sawScan = true;
        break;
      }
      if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) continue;
      if (offset + 2 > bytes.length - 2) return undefined;
      const length = bytes[offset]! * 0x100 + bytes[offset + 1]!;
      if (length < 2 || offset + length > bytes.length - 2) return undefined;
      if ((marker >= 0xc0 && marker <= 0xcf) && ![0xc4, 0xc8, 0xcc].includes(marker)) sawFrame = true;
      offset += length;
    }
    return sawFrame && sawScan ? 'image/jpeg' : undefined;
  }
  const gifHeader = has(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    has(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
  if (gifHeader) {
    if (bytes.length < 14) return undefined;
    let offset = 13;
    if ((bytes[10]! & 0x80) !== 0) offset += 3 * 2 ** ((bytes[10]! & 7) + 1);
    let sawImage = false;
    while (offset < bytes.length) {
      const marker = bytes[offset]!;
      offset += 1;
      if (marker === 0x3b) return sawImage && offset === bytes.length ? 'image/gif' : undefined;
      if (marker === 0x21) {
        offset += 1;
        const after = skipGifSubBlocks(bytes, offset);
        if (after === undefined) return undefined;
        offset = after;
      } else if (marker === 0x2c) {
        if (offset + 9 > bytes.length) return undefined;
        const packed = bytes[offset + 8]!;
        offset += 9;
        if ((packed & 0x80) !== 0) offset += 3 * 2 ** ((packed & 7) + 1);
        if (offset >= bytes.length) return undefined;
        offset += 1;
        const after = skipGifSubBlocks(bytes, offset);
        if (after === undefined) return undefined;
        offset = after;
        sawImage = true;
      } else return undefined;
    }
    return undefined;
  }
  if (has(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && has(bytes, 8, [0x57, 0x45, 0x42, 0x50]) && bytes.length >= 16) {
    const riffLength = 8 + uint32Le(bytes, 4);
    if (riffLength !== bytes.length || riffLength < 20) return undefined;
    let recognized = false;
    for (let offset = 12; offset + 8 <= bytes.length;) {
      const length = uint32Le(bytes, offset + 4);
      const end = offset + 8 + length;
      if (length === 0 || end > bytes.length || (length & 1) !== 0 && end >= bytes.length) return undefined;
      if (has(bytes, offset, [0x56, 0x50, 0x38, 0x20]) ||
        has(bytes, offset, [0x56, 0x50, 0x38, 0x4c]) ||
        has(bytes, offset, [0x56, 0x50, 0x38, 0x58])) recognized = true;
      offset = end + (length & 1);
    }
    return recognized ? 'image/webp' : undefined;
  }
  return undefined;
}

/** Preflights image byte size, declared MIME type, and structural container magic bytes in browser/shared contexts. */
export function preflightAttachmentImage(
  bytes: Uint8Array,
  declaredMimeType: string,
): { mimeType: AttachmentMimeType; sizeBytes: number } {
  if (bytes.byteLength === 0 || bytes.byteLength > ATTACHMENT_MAX_BYTES) {
    throw new AttachmentValidationError('ATTACHMENT_TOO_LARGE');
  }
  if (!attachmentMimeTypes.includes(declaredMimeType as AttachmentMimeType)) {
    throw new AttachmentValidationError('ATTACHMENT_UNSUPPORTED_TYPE');
  }
  const detected = detectAttachmentMimeTypePreflight(bytes);
  if (!detected) throw new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE');
  if (detected !== declaredMimeType) throw new AttachmentValidationError('ATTACHMENT_TYPE_MISMATCH');
  return { mimeType: detected, sizeBytes: bytes.byteLength };
}

/** Throws `AttachmentValidationError('ATTACHMENT_COUNT_EXCEEDED')` if `current + adding` exceeds {@link ATTACHMENT_MAX_COUNT}. */
export function validateAttachmentCount(current: number, adding = 1): void {
  if (
    !Number.isInteger(current) ||
    current < 0 ||
    !Number.isInteger(adding) ||
    adding < 0 ||
    current + adding > ATTACHMENT_MAX_COUNT
  ) {
    throw new AttachmentValidationError('ATTACHMENT_COUNT_EXCEEDED');
  }
}

/** Normalizes and truncates an untrusted filename into a safe attachment display name (`'screenshot'` fallback). */
export function sanitizeAttachmentDisplayName(value: string): string {
  const clean = Array.from(value.normalize('NFKC'))
    .map((character) => /[\u0000-\u001f\u007f/\\]/u.test(character) ? '-' : character)
    .join('')
    .replace(/[<>:"|?*]/gu, '-')
    .replace(/-+/gu, '-')
    .replace(/^[.\s-]+|[.\s-]+$/gu, '');
  let truncated = '';
  for (const character of clean) {
    if (truncated.length + character.length > ATTACHMENT_MAX_DISPLAY_NAME) break;
    truncated += character;
  }
  const trimmed = truncated.replace(/[.\s-]+$/gu, '');
  return trimmed || 'screenshot';
}

function attachmentFilename(effectId: string, mimeType: AttachmentMimeType): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(effectId)) {
    throw new TypeError('Attachment effect id must be a UUID.');
  }
  if (!attachmentMimeTypes.includes(mimeType)) throw new TypeError('Unsupported attachment MIME type.');
  return `${effectId.toLowerCase()}.${extensions[mimeType]}`;
}

/** Builds the canonical `attachments/<uuid>.<ext>` repository path for `effectId` and `mimeType`. */
export function createAttachmentPath(effectId: string, mimeType: AttachmentMimeType): string {
  return assertArtifactPath('attachments', `${ATTACHMENT_DIRECTORY}/${attachmentFilename(effectId, mimeType)}`);
}
