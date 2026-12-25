import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import { ATTACHMENT_MAX_COUNT } from '../../core/constants.js';
import {
  ATTACHMENT_DIRECTORY,
  ATTACHMENT_MAX_BYTES,
  AttachmentUploadRequest,
  AttachmentUploadResponse,
  AttachmentValidationError,
  createAttachmentPath,
  detectAttachmentMimeTypePreflight,
  preflightAttachmentImage,
  sanitizeAttachmentDisplayName,
  validateAttachmentCount,
  type AttachmentMimeType,
} from './attachments.js';
import { ATTACHMENT_MAX_DISPLAY_NAME } from './constants.js';

const uint32 = (value: number) => [
  (value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255,
];
const uint32Le = (value: number) => [
  value & 255, (value >>> 8) & 255, (value >>> 16) & 255, (value >>> 24) & 255,
];

function png(): Uint8Array {
  return Uint8Array.from([
    0x89, 0x50, 0x4e, 0x47, 13, 10, 26, 10,
    0, 0, 0, 13, 0x49, 0x48, 0x44, 0x52, ...uint32(1), ...uint32(1), 8, 6, 0, 0, 0, 0, 0, 0, 0,
    0, 0, 0, 1, 0x49, 0x44, 0x41, 0x54, 0, 0, 0, 0, 0,
    0, 0, 0, 0, 0x49, 0x45, 0x4e, 0x44, 0, 0, 0, 0,
  ]);
}

function image(mime: AttachmentMimeType): Uint8Array {
  switch (mime) {
    case 'image/png': return png();
    case 'image/jpeg': return Uint8Array.from([
      0xff, 0xd8, 0xff, 0xc0, 0, 11, 8, 0, 1, 0, 1, 1, 1, 0x11, 0,
      0xff, 0xda, 0, 8, 1, 1, 0, 0, 63, 0, 1, 0xff, 0xd9,
    ]);
    case 'image/gif': return Uint8Array.from([
      71, 73, 70, 56, 57, 97, 1, 0, 1, 0, 0, 0, 0,
      0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0, 2, 0, 0x3b,
    ]);
    case 'image/webp': return Uint8Array.from([
      82, 73, 70, 70, 14, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56, 76, 1, 0, 0, 0, 0x2f, 0,
    ]);
  }
}

function patch(bytes: Uint8Array, changes: Array<[number, number]>): Uint8Array {
  const result = Uint8Array.from(bytes);
  for (const [offset, value] of changes) result[offset] = value;
  return result;
}

it.each(['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const)('preflights %s signatures and exact MIME types', (mime) => {
  const bytes = image(mime);
  expect(detectAttachmentMimeTypePreflight(bytes)).toBe(mime);
  expect(preflightAttachmentImage(bytes, mime)).toEqual({ mimeType: mime, sizeBytes: bytes.byteLength });
});

it('rejects MIME mismatches, unsupported types and structural truncation during preflight', () => {
  expect(() => preflightAttachmentImage(png(), 'image/jpeg')).toThrowError(new AttachmentValidationError('ATTACHMENT_TYPE_MISMATCH'));
  expect(() => preflightAttachmentImage(png(), 'image/svg+xml')).toThrowError(new AttachmentValidationError('ATTACHMENT_UNSUPPORTED_TYPE'));
  for (const bytes of [
    png().slice(0, 8),
    Uint8Array.of(0xff, 0xd8, 0xff, 0xe0),
    image('image/gif').slice(0, -1),
    image('image/webp').slice(0, -1),
    Uint8Array.from(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')),
  ]) {
    expect(() => preflightAttachmentImage(bytes, 'image/png')).toThrow();
  }
});

it('rejects PNG chunk shapes before full validation', () => {
  const base = png();
  const cases = [
    base.slice(0, 32),
    patch(base, [[11, 0]]),
    patch(base, [[12, 0x69]]),
    patch(base, [[19, 0]]),
    patch(base, [[23, 0]]),
    patch(base, [[33, 0xff]]),
    patch(base, [[37, 0x50]]),
    Uint8Array.from([...base, 0]),
  ];
  for (const bytes of cases) expect(detectAttachmentMimeTypePreflight(bytes)).toBeUndefined();
});

it('rejects JPEG marker and scan shapes before full validation', () => {
  const base = image('image/jpeg');
  const cases = [
    base.slice(0, 3),
    patch(base, [[2, 0]]),
    patch(base, [[3, 0xd9]]),
    patch(base, [[3, 0xd0]]),
    patch(base, [[5, 1]]),
    patch(base, [[17, 0xff]]),
    base.slice(0, -2),
  ];
  for (const bytes of cases) expect(detectAttachmentMimeTypePreflight(bytes)).toBeUndefined();
});

it('rejects GIF palette, extension, image and trailer shapes during preflight', () => {
  const base = image('image/gif');
  const cases = [
    base.slice(0, 13),
    patch(base, [[13, 0x21]]),
    patch(base, [[13, 0x22]]),
    patch(base, [[22, 0x80]]),
    patch(base, [[base.length - 1, 0]]),
    Uint8Array.from([...base, 0]),
  ];
  for (const bytes of cases) expect(detectAttachmentMimeTypePreflight(bytes)).toBeUndefined();
});

it('rejects WebP RIFF and chunk shapes during preflight', () => {
  const base = image('image/webp');
  const cases = [
    base.slice(0, 15),
    patch(base, [[4, 0]]),
    patch(base, [[12, 0x58], [13, 0x58], [14, 0x58], [15, 0x58]]),
    patch(base, [[16, 0], [17, 0], [18, 0], [19, 0]]),
    patch(base, [[16, 0xff], [17, 0xff], [18, 0xff], [19, 0xff]]),
    Uint8Array.from([...base, 0]),
  ];
  for (const bytes of cases) expect(detectAttachmentMimeTypePreflight(bytes)).toBeUndefined();
});

it('never throws for deterministic single-byte preflight mutations', () => {
  for (const mime of ['image/png', 'image/jpeg', 'image/gif', 'image/webp'] as const) {
    const original = image(mime);
    for (let offset = 0; offset < original.length; offset += 1) {
      for (const mutation of [original[offset]! ^ 1, original[offset]! ^ 0x80, 0xff]) {
        const bytes = patch(original, [[offset, mutation]]);
        expect(() => detectAttachmentMimeTypePreflight(bytes)).not.toThrow();
        const detected = detectAttachmentMimeTypePreflight(bytes);
        if (detected) expect(() => preflightAttachmentImage(bytes, detected)).not.toThrow();
      }
    }
  }
});

it('uses one byte limit, accepting the boundary and rejecting the next byte', () => {
  const boundary = new Uint8Array(ATTACHMENT_MAX_BYTES);
  boundary.set(image('image/webp'));
  boundary.set(uint32Le(boundary.length - 8), 4);
  boundary.set(uint32Le(boundary.length - 20), 16);
  expect(preflightAttachmentImage(boundary, 'image/webp').sizeBytes).toBe(ATTACHMENT_MAX_BYTES);
  expect(() => preflightAttachmentImage(new Uint8Array(ATTACHMENT_MAX_BYTES + 1), 'image/webp'))
    .toThrowError(new AttachmentValidationError('ATTACHMENT_TOO_LARGE'));
});

it('uses the shared count limit at both boundaries', () => {
  expect(() => validateAttachmentCount(ATTACHMENT_MAX_COUNT - 1)).not.toThrow();
  expect(() => validateAttachmentCount(ATTACHMENT_MAX_COUNT)).toThrowError(
    new AttachmentValidationError('ATTACHMENT_COUNT_EXCEEDED'),
  );
  expect(() => validateAttachmentCount(ATTACHMENT_MAX_COUNT - 2, 2)).not.toThrow();
  expect(() => validateAttachmentCount(ATTACHMENT_MAX_COUNT - 2, 3)).toThrow();
  expect(() => validateAttachmentCount(-1)).toThrow();
  expect(() => validateAttachmentCount(1.5)).toThrow();
  expect(() => validateAttachmentCount(Number.NaN)).toThrow();
  expect(() => validateAttachmentCount(0, -1)).toThrow();
  expect(() => validateAttachmentCount(0, 0.5)).toThrow();
  expect(() => validateAttachmentCount(0, 0)).not.toThrow();
});

it('sanitizes display metadata without letting it select a path or extension', () => {
  expect(sanitizeAttachmentDisplayName('../../bad\\name.png')).toBe('bad-name.png');
  expect(sanitizeAttachmentDisplayName('  <a:b>\u0000  ')).toBe('a-b');
  expect(sanitizeAttachmentDisplayName('...')).toBe('screenshot');
  expect(sanitizeAttachmentDisplayName('x'.repeat(500))).toHaveLength(ATTACHMENT_MAX_DISPLAY_NAME);
  // Truncates at code-point boundaries without splitting surrogate pairs and trims trailing separators.
  const withEmoji = `${'a'.repeat(ATTACHMENT_MAX_DISPLAY_NAME - 1)}😀b.png`;
  const sanitizedEmoji = sanitizeAttachmentDisplayName(withEmoji);
  expect(sanitizedEmoji).toBe('a'.repeat(ATTACHMENT_MAX_DISPLAY_NAME - 1));
  expect(sanitizedEmoji.isWellFormed()).toBe(true);
  const withDashBeforeEmoji = `${'a'.repeat(ATTACHMENT_MAX_DISPLAY_NAME - 2)}-😀b.png`;
  expect(sanitizeAttachmentDisplayName(withDashBeforeEmoji)).toBe('a'.repeat(ATTACHMENT_MAX_DISPLAY_NAME - 2));
  const effectId = '123e4567-e89b-12d3-a456-426614174000';
  const path = createAttachmentPath(effectId, 'image/jpeg');
  expect(path).toBe(`${ATTACHMENT_DIRECTORY}/${effectId}.jpg`);
  expect(path).not.toContain('name.png');
  expect(path.startsWith(`${ATTACHMENT_DIRECTORY}/`)).toBe(true);
  expect(createAttachmentPath('123e4567-e89b-12d3-a456-426614174001', 'image/png')).not.toBe(path);
  expect(() => createAttachmentPath('../request:id', 'image/png')).toThrow('UUID');
  expect(ATTACHMENT_DIRECTORY).toBe('attachments');
  expect(createAttachmentPath('123E4567-E89B-12D3-A456-426614174000', 'image/png'))
    .toBe(`attachments/${effectId}.png`);
  expect(createAttachmentPath(effectId, 'image/jpeg')).toBe(`attachments/${effectId}.jpg`);
  expect(createAttachmentPath(effectId, 'image/gif')).toBe(`attachments/${effectId}.gif`);
  expect(createAttachmentPath(effectId, 'image/webp')).toBe(`attachments/${effectId}.webp`);
  expect(() => createAttachmentPath('../request:id', 'image/png')).toThrow('UUID');
  expect(() => createAttachmentPath(effectId, 'image/svg+xml' as AttachmentMimeType)).toThrow('MIME');
  expect(sanitizeAttachmentDisplayName('\t  - . \u007f')).toBe('screenshot');
  expect(sanitizeAttachmentDisplayName('Ａ：Ｂ\\ＣＤ')).toBe('A-B-CD');
});

describe('TypeBox contracts', () => {
  const request = {
    requestId: 'request-1', batchId: 'batch-1', displayName: 'screen.png', mimeType: 'image/png',
    contentBase64: Buffer.from(png()).toString('base64'),
  };

  it('binds limits and rejects extra or out-of-contract request fields', () => {
    expect(Value.Check(AttachmentUploadRequest, request)).toBe(true);
    expect(Value.Check(AttachmentUploadRequest, { ...request, contentBase64: '%%%' })).toBe(false);
    expect(Value.Check(AttachmentUploadRequest, { ...request, extra: true })).toBe(false);
    expect(Value.Check(AttachmentUploadRequest, { ...request, batchId: '' })).toBe(false);
    expect(Value.Check(AttachmentUploadRequest, { ...request, mimeType: 'image/svg+xml' })).toBe(false);
  });

  it('accepts a PNG containing a zero-length IDAT chunk alongside nonempty image data', () => {
    const base = png();
    const withEmptyIdat = new Uint8Array(base.length + 12);
    withEmptyIdat.set(base.subarray(0, 33), 0);
    withEmptyIdat.set([0, 0, 0, 0, 73, 68, 65, 84, 0x35, 0xaf, 0x06, 0x1e], 33);
    withEmptyIdat.set(base.subarray(33), 45);
    expect(preflightAttachmentImage(withEmptyIdat, 'image/png')).toEqual({
      mimeType: 'image/png',
      sizeBytes: withEmptyIdat.byteLength,
    });
    const onlyEmptyIdat = new Uint8Array(33 + 12 + 12);
    onlyEmptyIdat.set(base.subarray(0, 33), 0);
    onlyEmptyIdat.set([0, 0, 0, 0, 73, 68, 65, 84, 0x35, 0xaf, 0x06, 0x1e], 33);
    onlyEmptyIdat.set(base.subarray(base.length - 12), 45);
    expect(() => preflightAttachmentImage(onlyEmptyIdat, 'image/png')).toThrow(
      new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE'),
    );
  });

  it('prechecks a maximum-size encoded request without overflowing the regex stack', () => {
    const contentBase64 = Buffer.alloc(ATTACHMENT_MAX_BYTES).toString('base64');
    expect(Value.Check(AttachmentUploadRequest, { ...request, contentBase64 })).toBe(true);
    expect(Value.Check(AttachmentUploadRequest, { ...request, contentBase64: `${contentBase64}AAAA` })).toBe(false);
  });

  it('bounds response metadata and paths', () => {
    const response = {
      id: 'attachment-1', url: `https://github.com/org/repo/raw/${'a'.repeat(40)}/${ATTACHMENT_DIRECTORY}/file.png`,
      previewUrl: '/api/attachments/attachment-1', mimeType: 'image/png', sizeBytes: 10,
      displayName: 'screenshot.png',
    };
    expect(Value.Check(AttachmentUploadResponse, response)).toBe(true);
    expect(Value.Check(AttachmentUploadResponse, { ...response, sizeBytes: ATTACHMENT_MAX_BYTES + 1 })).toBe(false);
    expect(Value.Check(AttachmentUploadResponse, { ...response, previewUrl: 'https://other.example/a' })).toBe(false);
    expect(Value.Check(AttachmentUploadResponse, { ...response, displayName: '' })).toBe(false);
  });
});
