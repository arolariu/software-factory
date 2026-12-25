import Value from 'typebox/value';
import { deflateSync } from 'node:zlib';
import sharp from 'sharp';
import { describe, expect, it, vi } from 'vitest';
import { ATTACHMENT_MAX_COUNT } from '../../../../shared/core/constants.js';
import { ATTACHMENT_MAX_DISPLAY_NAME } from '../../../../shared/slices/artifacts/constants.js';
import {
  ATTACHMENT_DIRECTORY,
  ATTACHMENT_MAX_BYTES,
  AttachmentUploadRequest,
  AttachmentUploadResponse,
  AttachmentValidationError,
  createAttachmentPath,
  sanitizeAttachmentDisplayName,
  validateAttachmentCount,
  type AttachmentMimeType,
} from '../../../../shared/slices/artifacts/attachments.js';
import { createHash } from 'node:crypto';
import { validateAttachmentImage } from './image-validation.js';

const fixtures: Record<AttachmentMimeType, Uint8Array> = {
  'image/png': Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64'),
  'image/jpeg': Uint8Array.from([
    0xff, 0xd8,
    0xff, 0xdb, 0x00, 0x43, 0x00, ...Array(64).fill(1),
    0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x01, 0x00, 0x01, 0x01, 0x01, 0x11, 0x00,
    0xff, 0xc4, 0x00, 0x14, 0x00,
    1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0xff, 0xc4, 0x00, 0x14, 0x10,
    1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0,
    0xff, 0xda, 0x00, 0x08, 0x01, 0x01, 0x00, 0x00, 0x3f, 0x00,
    0x3f, 0xff, 0xd9,
  ]),
  'image/gif': Buffer.from('R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAkQBADs=', 'base64'),
  'image/webp': Buffer.from('UklGRiIAAABXRUJQVlA4IBYAAAAwAQCdASoBAAEADsD+JaQAA3AAAAAA', 'base64'),
};

function copy(mime: AttachmentMimeType): Uint8Array {
  return Uint8Array.from(fixtures[mime]);
}

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let offset = start; offset < end; offset += 1) {
    crc ^= bytes[offset] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function writeU32(bytes: Uint8Array, offset: number, value: number): void {
  bytes.set([(value >>> 24) & 255, (value >>> 16) & 255, (value >>> 8) & 255, value & 255], offset);
}

function patch(bytes: Uint8Array, changes: Array<[number, number]>): Uint8Array {
  const result = Uint8Array.from(bytes);
  for (const [offset, value] of changes) result[offset] = value;
  return result;
}

function writeChunkCrc(bytes: Uint8Array, start: number, length: number): Uint8Array {
  const result = Uint8Array.from(bytes);
  writeU32(result, start + 8 + length, crc32(result, start + 4, start + 8 + length));
  return result;
}

function pngChunk(type: string, data: Uint8Array = new Uint8Array()): Uint8Array {
  const result = new Uint8Array(12 + data.length);
  writeU32(result, 0, data.length);
  result.set(Buffer.from(type, 'ascii'), 4);
  result.set(data, 8);
  writeU32(result, 8 + data.length, crc32(result, 4, 8 + data.length));
  return result;
}

function buildPng(chunks: Uint8Array[], ihdr = Uint8Array.from(fixtures['image/png'].subarray(16, 29))): Uint8Array {
  const parts = [fixtures['image/png'].subarray(0, 8), pngChunk('IHDR', ihdr), ...chunks, pngChunk('IEND')];
  const result = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) { result.set(part, offset); offset += part.length; }
  return result;
}

const invalidImage = new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE');

async function rejectsImage(bytes: Uint8Array, mime: AttachmentMimeType): Promise<void> {
  await expect(validateAttachmentImage(bytes, mime)).rejects.toThrowError(invalidImage);
}

it.each(Object.keys(fixtures) as AttachmentMimeType[])('accepts a real %s fixture and returns its content digest', async (mime) => {
  const bytes = copy(mime);
  await expect(validateAttachmentImage(bytes, mime)).resolves.toEqual({
    mimeType: mime,
    sizeBytes: bytes.byteLength,
    contentDigest: createHash('sha256').update(bytes).digest('hex'),
  });
});

it('checks PNG CRCs and the complete zlib scanline stream', async () => {
  const zeroLengthIdat = copy('image/png');
  const end = zeroLengthIdat.length;
  const withEmptyChunk = new Uint8Array(end + 12);
  withEmptyChunk.set(zeroLengthIdat.subarray(0, 37));
  withEmptyChunk.set([0, 0, 0, 0, 73, 68, 65, 84, 0x35, 0xaf, 0x06, 0x1e], 33);
  withEmptyChunk.set(zeroLengthIdat.subarray(33), 45);
  await expect(validateAttachmentImage(withEmptyChunk, 'image/png')).resolves.toMatchObject({ mimeType: 'image/png' });

  const badCrc = copy('image/png');
  badCrc[29] = (badCrc[29] ?? 0) ^ 1;
  await expect(validateAttachmentImage(badCrc, 'image/png')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE'),
  );

  const badCompression = copy('image/png');
  badCompression.set([0xff, 0xff], 41);
  writeU32(badCompression, 52, crc32(badCompression, 37, 52));
  await expect(validateAttachmentImage(badCompression, 'image/png')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE'),
  );

  const badFilter = copy('image/png');
  const compressed = deflateSync(Uint8Array.of(5, 0, 255));
  expect(compressed).toHaveLength(11);
  badFilter.set(compressed, 41);
  writeU32(badFilter, 52, crc32(badFilter, 37, 52));
  await expect(validateAttachmentImage(badFilter, 'image/png')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE'),
  );
});

it('rejects malformed JPEG frames, tables and entropy scans', async () => {
  const zeroHeight = copy('image/jpeg');
  zeroHeight.set([0, 0], 76);
  await expect(validateAttachmentImage(zeroHeight, 'image/jpeg')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE'),
  );

  const truncatedTable = copy('image/jpeg').slice(0, 70);
  await expect(validateAttachmentImage(truncatedTable, 'image/jpeg')).rejects.toThrow();

  const missingEntropy = copy('image/jpeg').slice(0, -3);
  await expect(validateAttachmentImage(missingEntropy, 'image/jpeg')).rejects.toThrow();

  const tooManyPixels = copy('image/jpeg');
  tooManyPixels.set([0x3f, 0xff, 0x3f, 0xff], 75);
  await expect(validateAttachmentImage(tooManyPixels, 'image/jpeg')).rejects.toThrow();

  const progressive = copy('image/jpeg');
  progressive[74] = 0xc2;
  await expect(validateAttachmentImage(progressive, 'image/jpeg')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE'),
  );
});

it('validates GIF dimensions, palettes and LZW image data', async () => {
  const badDimensions = copy('image/gif');
  badDimensions[8] = 0;
  badDimensions[9] = 0;
  await expect(validateAttachmentImage(badDimensions, 'image/gif')).rejects.toThrow();

  const badCodeSize = copy('image/gif');
  badCodeSize[29] = 9;
  await expect(validateAttachmentImage(badCodeSize, 'image/gif')).rejects.toThrow();

  const prematureEnd = copy('image/gif');
  prematureEnd.set([0x04, 0x00], 31);
  await expect(validateAttachmentImage(prematureEnd, 'image/gif')).rejects.toThrow();
});

it('validates WebP RIFF chunks and rejects unsafe WebP variants', async () => {
  const badSize = copy('image/webp');
  badSize[4] = 1;
  await expect(validateAttachmentImage(badSize, 'image/webp')).rejects.toThrow();

  const badFrame = copy('image/webp');
  badFrame[24] = (badFrame[24] ?? 0) ^ 1;
  await expect(validateAttachmentImage(badFrame, 'image/webp')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE'),
  );

  const badPartition = copy('image/webp');
  badPartition[22] = 0xff;
  await expect(validateAttachmentImage(badPartition, 'image/webp')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE'),
  );

  const badEntropy = copy('image/webp');
  badEntropy.set([0xff, 0xff, 0xff, 0xff, 0xff], 30);
  await expect(validateAttachmentImage(badEntropy, 'image/webp')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE'),
  );

  const lossless = await sharp({
    create: { width: 2, height: 2, channels: 3, background: { r: 12, g: 34, b: 56 } },
  }).webp({ lossless: true }).toBuffer();
  const extended = await sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 0.5 } },
  }).webp({ lossless: false }).toBuffer();
  expect(lossless.subarray(12, 16).toString()).toBe('VP8L');
  expect(extended.subarray(12, 16).toString()).toBe('VP8X');
  await expect(validateAttachmentImage(lossless, 'image/webp')).resolves.toMatchObject({ mimeType: 'image/webp' });
  await expect(validateAttachmentImage(extended, 'image/webp')).resolves.toMatchObject({ mimeType: 'image/webp' });

  const rawFrames = Buffer.from([
    // Frame 1 (2x2 RGBA: red)
    255, 0, 0, 255, 255, 0, 0, 255,
    255, 0, 0, 255, 255, 0, 0, 255,
    // Frame 2 (2x2 RGBA: blue)
    0, 0, 255, 255, 0, 0, 255, 255,
    0, 0, 255, 255, 0, 0, 255, 255,
  ]);
  const animated = await sharp(rawFrames, { raw: { width: 2, height: 4, channels: 4, pageHeight: 2 } })
    .webp({ lossless: true, delay: [100, 100] })
    .toBuffer();
  expect(animated.subarray(12, 16).toString()).toBe('VP8X');
  expect(animated.includes(Buffer.from('ANIM'))).toBe(true);
  expect(animated.includes(Buffer.from('ANMF'))).toBe(true);
  await expect(validateAttachmentImage(animated, 'image/webp')).resolves.toMatchObject({ mimeType: 'image/webp' });

  // Reject malformed animated WebP (corrupted frame dimensions exceeding canvas).
  const badAnmf = Uint8Array.from(animated);
  const anmfOffset = Buffer.from(badAnmf).indexOf('ANMF');
  expect(anmfOffset).toBeGreaterThan(0);
  badAnmf[anmfOffset + 8 + 6] = 10; // frame width exceeds 2px canvas
  await expect(validateAttachmentImage(badAnmf, 'image/webp')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE'),
  );

  // Reject ANIM chunk when VP8X animation flag is unset.
  const animWithoutFlag = Uint8Array.from(animated);
  animWithoutFlag[20] = (animWithoutFlag[20] ?? 0) & ~0x02;
  await expect(validateAttachmentImage(animWithoutFlag, 'image/webp')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE'),
  );

  // Transparent lossless WebP with metadata (VP8X alpha flag + VP8L without separate ALPH chunk)
  const transparentLosslessWithMeta = await sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 10, g: 20, b: 30, alpha: 0.5 } },
  }).withExif({ IFD0: { Software: 'software-factory-test' } }).webp({ lossless: true }).toBuffer();
  expect(transparentLosslessWithMeta.subarray(12, 16).toString()).toBe('VP8X');
  expect((transparentLosslessWithMeta[20]! & 0x10) !== 0).toBe(true);
  expect(transparentLosslessWithMeta.includes(Buffer.from('VP8L'))).toBe(true);
  expect(transparentLosslessWithMeta.includes(Buffer.from('ALPH'))).toBe(false);
  await expect(validateAttachmentImage(transparentLosslessWithMeta, 'image/webp'))
    .resolves.toMatchObject({ mimeType: 'image/webp' });

  // Compressible 8K (7680x4320) RGBA PNG (>64 MiB inflated scanlines, <10 MiB file, <64M pixels) streams cleanly.
  const largeScreenshot = await sharp({
    create: { width: 7680, height: 4320, channels: 4, background: { r: 30, g: 40, b: 50, alpha: 1 } },
  }).png({ compressionLevel: 9 }).toBuffer();
  expect(largeScreenshot.byteLength).toBeLessThan(ATTACHMENT_MAX_BYTES);
  await expect(validateAttachmentImage(largeScreenshot, 'image/png'))
    .resolves.toMatchObject({ mimeType: 'image/png', sizeBytes: largeScreenshot.byteLength });
});

it('releases an image slot on decode failure without exceeding two active decodes', async () => {
  type Image = ReturnType<typeof sharp>;
  const prototype: Image = Object.getPrototypeOf(sharp());
  const decode = prototype.stats;
  const full = Promise.withResolvers<void>();
  const replacement = Promise.withResolvers<void>();
  let started = 0;
  let active = 0;
  let peak = 0;
  const stats = vi.spyOn(prototype, 'stats').mockImplementation(async function (this: Image) {
    const index = started++;
    peak = Math.max(peak, ++active);
    try {
      if (index === 0) {
        await full.promise;
        throw new Error('decode failed');
      }
      if (index === 1) {
        full.resolve();
        await replacement.promise;
      } else {
        replacement.resolve();
      }
      return await decode.call(this);
    } finally {
      active--;
    }
  });
  try {
    const results = await Promise.allSettled(
      Array.from({ length: 6 }, () => validateAttachmentImage(copy('image/jpeg'), 'image/jpeg')),
    );
    expect(peak).toBe(2);
    expect(results[0]).toMatchObject({ status: 'rejected', reason: invalidImage });
    expect(results.slice(1).every((result) => result.status === 'fulfilled')).toBe(true);
  } finally {
    stats.mockRestore();
  }
});

it.each([
  ['short header', copy('image/png').slice(0, 44)],
  ['IHDR length', patch(copy('image/png'), [[11, 12]])],
  ['IHDR type', patch(copy('image/png'), [[12, 0x69]])],
  ['zero width', patch(copy('image/png'), [[19, 0]])],
  ['zero height', patch(copy('image/png'), [[23, 0]])],
  ['oversized signed width', writeChunkCrc(patch(copy('image/png'), [[16, 0x80]]), 8, 13)],
  ['oversized pixel count', writeChunkCrc(patch(copy('image/png'), [[19, 0xff], [23, 0xff]]), 8, 13)],
  ['invalid compression', writeChunkCrc(patch(copy('image/png'), [[26, 1]]), 8, 13)],
  ['invalid filter method', writeChunkCrc(patch(copy('image/png'), [[27, 1]]), 8, 13)],
  ['invalid interlace', writeChunkCrc(patch(copy('image/png'), [[28, 2]]), 8, 13)],
  ['invalid color type', writeChunkCrc(patch(copy('image/png'), [[25, 1]]), 8, 13)],
  ['invalid bit depth', writeChunkCrc(patch(copy('image/png'), [[24, 4]]), 8, 13)],
] as const)('rejects PNG header variant: %s', async (_name, bytes) => {
  await rejectsImage(bytes, 'image/png');
});

it('rejects PNG chunk ordering and palette variants', async () => {
  const ihdr = pngChunk('IHDR', fixtures['image/png'].subarray(16, 29));
  const idat = pngChunk('IDAT', fixtures['image/png'].subarray(41, 52));
  const png = (chunks: Uint8Array[]) => buildPng(chunks);
  const color3Ihdr = Uint8Array.from(fixtures['image/png'].subarray(16, 29));
  color3Ihdr[9] = 3;
  const indexedData = deflateSync(Uint8Array.of(0, 0));
  const cases = [
    buildPng([ihdr, idat]),
    png([pngChunk('ABCD'), idat]),
    png([idat, pngChunk('tEXt', Uint8Array.of(1)), idat]),
    png([pngChunk('PLTE'), idat]),
    png([pngChunk('PLTE', Uint8Array.of(0, 1)), idat]),
    buildPng([pngChunk('PLTE', Uint8Array.of(0, 0, 0)), pngChunk('PLTE', Uint8Array.of(0, 0, 0)),
      pngChunk('IDAT', indexedData)], color3Ihdr),
    buildPng([pngChunk('IDAT', indexedData), pngChunk('PLTE', Uint8Array.of(0, 0, 0))], color3Ihdr),
    buildPng([pngChunk('IDAT', indexedData)], color3Ihdr),
  ];
  for (const bytes of cases) await rejectsImage(bytes, 'image/png');

  await expect(validateAttachmentImage(
    buildPng([pngChunk('PLTE', Uint8Array.of(0, 0, 0)), pngChunk('IDAT', indexedData)], color3Ihdr),
    'image/png',
  )).resolves.toMatchObject({ mimeType: 'image/png' });
  await expect(validateAttachmentImage(png([idat, pngChunk('IDAT')]), 'image/png'))
    .resolves.toMatchObject({ mimeType: 'image/png' });
  const missingEnd = Uint8Array.from(fixtures['image/png'].subarray(0, -12));
  await rejectsImage(missingEnd, 'image/png');
  await rejectsImage(png([pngChunk('IDAT', new Uint8Array())]), 'image/png');
});

it('rejects PNG scanline stream shape violations', async () => {
  const validIhdr = Uint8Array.from(fixtures['image/png'].subarray(16, 29));
  const streams = [
    deflateSync(Uint8Array.of(0)),
    deflateSync(Uint8Array.of(0, 1, 2, 3, 4, 5, 6)),
    deflateSync(Uint8Array.of(5, 1, 2, 3, 4)),
    Uint8Array.of(0x78, 0x9c, 0),
  ];
  for (const stream of streams) await rejectsImage(buildPng([pngChunk('IDAT', stream)], validIhdr), 'image/png');
});

it('validates progressive JPEG but rejects marker and entropy variants', async () => {
  const progressive = await sharp({
    create: { width: 3, height: 2, channels: 3, background: { r: 5, g: 10, b: 15 } },
  }).jpeg({ progressive: true }).toBuffer();
  await expect(validateAttachmentImage(progressive, 'image/jpeg')).resolves.toMatchObject({ mimeType: 'image/jpeg' });

  const jpeg = copy('image/jpeg');
  const variants = [
    jpeg.slice(0, 2),
    jpeg.slice(0, -2),
    Uint8Array.from([...jpeg, 0]),
    patch(jpeg, [[2, 0]]),
    patch(jpeg, [[3, 0]]),
    patch(jpeg, [[71, 0]]),
    patch(jpeg, [[75, 0]]),
    patch(jpeg, [[80, 0]]),
    patch(jpeg, [[83, 0x05]]),
    patch(jpeg, [[88, 0xff]]),
  ];
  for (const bytes of variants) await rejectsImage(bytes, 'image/jpeg');
});

it('validates GIF87a and rejects structural and LZW variants', async () => {
  const gif87a = patch(copy('image/gif'), [[4, 0x37]]);
  await expect(validateAttachmentImage(gif87a, 'image/gif')).resolves.toMatchObject({ mimeType: 'image/gif' });
  const recoloredPalette = patch(copy('image/gif'), [[13, 0x11], [14, 0xff], [15, 0xff]]);
  await expect(validateAttachmentImage(recoloredPalette, 'image/gif'))
    .resolves.toMatchObject({ mimeType: 'image/gif' });

  const gif = copy('image/gif');
  const variants = [
    gif.slice(0, 13),
    patch(gif, [[6, 0], [7, 0]]),
    patch(gif, [[8, 0], [9, 0]]),
    patch(gif, [[10, 0]]),
    patch(gif, [[22, 0x80]]),
    patch(gif, [[29, 0], [30, 0], [31, 0]]),
    patch(gif, [[31, 0xff]]),
    patch(gif, [[gif.length - 1, 0]]),
  ];
  for (const bytes of variants) await rejectsImage(bytes, 'image/gif');
});

it('rejects WebP RIFF, chunk ordering, padding and frame variants', async () => {
  const webp = copy('image/webp');
  const variants = [
    webp.slice(0, 15),
    patch(webp, [[4, webp[4]! ^ 1]]),
    patch(webp, [[12, 0x58]]),
    patch(webp, [[16, 0], [17, 0], [18, 0], [19, 0]]),
    patch(webp, [[20, 0xff]]),
    patch(webp, [[24, 0xff]]),
  ];
  for (const bytes of variants) await rejectsImage(bytes, 'image/webp');

  const extended = await sharp({
    create: { width: 2, height: 2, channels: 4, background: { r: 12, g: 34, b: 56, alpha: 0.5 } },
  }).webp().toBuffer();
  const duplicateChunk = Buffer.concat([extended.subarray(0, 30), extended.subarray(12)]);
  const length = duplicateChunk.length - 8;
  duplicateChunk.writeUInt32LE(length, 4);
  await rejectsImage(duplicateChunk, 'image/webp');

  // Interlaced (Adam7) PNG, palette overflow on 1-bit colorType 3, and non-zero IEND length
  const interlacedPng = await sharp({
    create: { width: 9, height: 9, channels: 4, background: { r: 20, g: 40, b: 60, alpha: 1 } },
  }).png({ progressive: true }).toBuffer();
  await expect(validateAttachmentImage(interlacedPng, 'image/png')).resolves.toMatchObject({ mimeType: 'image/png' });

  const oneBitIhdr = Uint8Array.from(fixtures['image/png'].subarray(16, 29));
  oneBitIhdr[8] = 1; // bitDepth 1 -> max 2 palette entries
  oneBitIhdr[9] = 3; // colorType 3
  await rejectsImage(
    buildPng([pngChunk('PLTE', new Uint8Array(9)), pngChunk('IDAT', deflateSync(Uint8Array.of(0, 0)))], oneBitIhdr),
    'image/png',
  );

  // GIF with >= 16 pixels triggers LZW code-size growth (> 3 bits) and valid multi-code dictionary
  const largerGif = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 100, g: 150, b: 200 } },
  }).gif().toBuffer();
  await expect(validateAttachmentImage(largerGif, 'image/gif')).resolves.toMatchObject({ mimeType: 'image/gif' });

  // GIF without global OR local palette is rejected
  const noPaletteGif = Uint8Array.from([
    0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0x00, 0, 0,
    0x2c, 0, 0, 0, 0, 1, 0, 1, 0, 0x00, 2, 2, 0x4c, 0x01, 0, 0x3b,
  ]);
  await rejectsImage(noPaletteGif, 'image/gif');

  // Multi-component interleaved JPEG (YCbCr 4:2:0) exercises interleaved MCU & AC ZRL paths
  const interleavedJpeg = await sharp({
    create: { width: 16, height: 16, channels: 3, background: { r: 200, g: 50, b: 20 } },
  }).jpeg({ chromaSubsampling: '4:2:0', quality: 80 }).toBuffer();
  await expect(validateAttachmentImage(interleavedJpeg, 'image/jpeg')).resolves.toMatchObject({ mimeType: 'image/jpeg' });

  // Animated lossy WebP with alpha exercises ANMF ALPH sub-chunk; tampered ALPH/VP8/padding variants are rejected
  const rawAnim = Buffer.from([
    255, 0, 0, 128, 0, 255, 0, 255,
    0, 0, 255, 128, 255, 255, 0, 255,
    0, 255, 0, 128, 255, 0, 0, 255,
    255, 255, 0, 128, 0, 0, 255, 255,
  ]);
  const lossyAnim = await sharp(rawAnim, { raw: { width: 2, height: 4, channels: 4, pageHeight: 2 } })
    .webp({ lossless: false, alphaQuality: 80, delay: [50, 50] })
    .toBuffer();
  await expect(validateAttachmentImage(lossyAnim, 'image/webp')).resolves.toMatchObject({ mimeType: 'image/webp' });

  // Reject ANMF with invalid reserved flag bits, short ANMF (<24), and odd-chunk non-zero padding byte
  const anmfPos = lossyAnim.indexOf('ANMF');
  if (anmfPos > 0) {
    const badFlags = Uint8Array.from(lossyAnim);
    badFlags[anmfPos + 8 + 15] = 0x04;
    await rejectsImage(badFlags, 'image/webp');
  }
  const oddChunkBadPad = Buffer.concat([
    Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP'),
    Buffer.from('VP8 '), Buffer.from([5, 0, 0, 0]), Buffer.from([0, 0, 0, 0, 0, 0x01]),
  ]);
  oddChunkBadPad.writeUInt32LE(oddChunkBadPad.length - 8, 4);
  await rejectsImage(oddChunkBadPad, 'image/webp');
});

it('fails closed for deterministic single-byte mutations of every supported image', async () => {
  for (const mime of Object.keys(fixtures) as AttachmentMimeType[]) {
    const original = copy(mime);
    for (let offset = 0; offset < original.length; offset += 1) {
      for (const mutation of [original[offset]! ^ 1, original[offset]! ^ 0x80, 0xff]) {
        const bytes = Uint8Array.from(original);
        bytes[offset] = mutation;
        try {
          const validated = await validateAttachmentImage(bytes, mime);
          expect(validated.mimeType).toBe(mime);
        } catch (error) {
          expect(error).toBeInstanceOf(AttachmentValidationError);
        }
      }
    }
  }
});

it('rejects declared MIME mismatches, unsupported types, truncation and spoofed signatures', async () => {
  await expect(validateAttachmentImage(new Uint8Array(), 'image/png'))
    .rejects.toThrowError(new AttachmentValidationError('ATTACHMENT_TOO_LARGE'));
  await expect(validateAttachmentImage(copy('image/png'), 'image/jpeg')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_TYPE_MISMATCH'),
  );
  await expect(validateAttachmentImage(copy('image/png'), 'image/svg+xml')).rejects.toThrowError(
    new AttachmentValidationError('ATTACHMENT_UNSUPPORTED_TYPE'),
  );
  for (const mime of Object.keys(fixtures) as AttachmentMimeType[]) {
    await expect(validateAttachmentImage(copy(mime).slice(0, -1), mime)).rejects.toThrow();
  }
  await expect(validateAttachmentImage(Uint8Array.from(Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"/>')), 'image/png'))
    .rejects.toThrow();
});

it('uses one byte limit, accepting a valid padded boundary and rejecting the next byte', async () => {
  const boundaryGif = Buffer.alloc(ATTACHMENT_MAX_BYTES);
  const base = copy('image/gif');
  boundaryGif.set(base.subarray(0, -1), 0);
  let offset = base.length - 1;
  boundaryGif.set([0x21, 0xfe], offset);
  offset += 2;
  let remaining = ATTACHMENT_MAX_BYTES - offset - 2;
  while (remaining >= 256) {
    boundaryGif[offset++] = 255;
    offset += 255;
    remaining -= 256;
  }
  if (remaining > 0) {
    boundaryGif[offset++] = remaining - 1;
    offset += remaining - 1;
  }
  boundaryGif[offset++] = 0;
  boundaryGif[offset] = 0x3b;
  await expect(validateAttachmentImage(boundaryGif, 'image/gif')).resolves.toMatchObject({ sizeBytes: ATTACHMENT_MAX_BYTES });
  await expect(validateAttachmentImage(new Uint8Array(ATTACHMENT_MAX_BYTES + 1), 'image/gif'))
    .rejects.toThrowError(new AttachmentValidationError('ATTACHMENT_TOO_LARGE'));
});

it('uses the shared count limit at both boundaries', () => {
  expect(() => validateAttachmentCount(ATTACHMENT_MAX_COUNT - 1)).not.toThrow();
  expect(() => validateAttachmentCount(ATTACHMENT_MAX_COUNT)).toThrowError(
    new AttachmentValidationError('ATTACHMENT_COUNT_EXCEEDED'),
  );
  expect(() => validateAttachmentCount(ATTACHMENT_MAX_COUNT - 2, 2)).not.toThrow();
  expect(() => validateAttachmentCount(ATTACHMENT_MAX_COUNT - 2, 3)).toThrow();
  expect(() => validateAttachmentCount(-1)).toThrow();
});

it('sanitizes display metadata without letting it select a path or extension', () => {
  expect(sanitizeAttachmentDisplayName('../../bad\\name.png')).toBe('bad-name.png');
  expect(sanitizeAttachmentDisplayName('  <a:b>\u0000  ')).toBe('a-b');
  expect(sanitizeAttachmentDisplayName('...')).toBe('screenshot');
  expect(sanitizeAttachmentDisplayName('x'.repeat(500))).toHaveLength(ATTACHMENT_MAX_DISPLAY_NAME);
  const effectId = '123e4567-e89b-12d3-a456-426614174000';
  const path = createAttachmentPath(effectId, 'image/jpeg');
  expect(path).toBe(`${ATTACHMENT_DIRECTORY}/${effectId}.jpg`);
  expect(path).not.toContain('name.png');
  expect(path.startsWith(`${ATTACHMENT_DIRECTORY}/`)).toBe(true);
  expect(createAttachmentPath('123e4567-e89b-12d3-a456-426614174001', 'image/png')).not.toBe(path);
  expect(() => createAttachmentPath('../request:id', 'image/png')).toThrow('UUID');
  expect(ATTACHMENT_DIRECTORY).toBe('attachments');
});

describe('TypeBox contracts', () => {
  const request = {
    requestId: 'request-1', batchId: 'batch-1', displayName: 'screen.png', mimeType: 'image/png',
    contentBase64: Buffer.from(copy('image/png')).toString('base64'),
  };

  it('binds limits and rejects extra or out-of-contract request fields', () => {
    expect(Value.Check(AttachmentUploadRequest, request)).toBe(true);
    expect(Value.Check(AttachmentUploadRequest, { ...request, contentBase64: '%%%' })).toBe(false);
    expect(Value.Check(AttachmentUploadRequest, { ...request, extra: true })).toBe(false);
    expect(Value.Check(AttachmentUploadRequest, { ...request, batchId: '' })).toBe(false);
    expect(Value.Check(AttachmentUploadRequest, { ...request, mimeType: 'image/svg+xml' })).toBe(false);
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
