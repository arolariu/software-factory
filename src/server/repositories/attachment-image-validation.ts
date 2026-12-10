import { createHash } from 'node:crypto';
import { createInflate } from 'node:zlib';
import sharp from 'sharp';
import { ATTACHMENT_MAX_BYTES, attachmentMimeTypes, AttachmentValidationError, type AttachmentMimeType } from '../../shared/attachments.js';

const MAX_IMAGE_PIXELS = 64 * 1024 * 1024;
const MAX_CONCURRENT_VALIDATIONS = 2;

let activeValidations = 0;
const validationQueue: Array<() => void> = [];

async function withValidationSlot<T>(operation: () => Promise<T>): Promise<T> {
  if (activeValidations >= MAX_CONCURRENT_VALIDATIONS) {
    await new Promise<void>((resolve) => { validationQueue.push(resolve); });
  }
  activeValidations += 1;
  try {
    return await operation();
  } finally {
    activeValidations -= 1;
    const next = validationQueue.shift();
    if (next) next();
  }
}

function has(bytes: Uint8Array, offset: number, expected: readonly number[]): boolean {
  return bytes.length >= offset + expected.length && expected.every((value, index) => bytes[offset + index] === value);
}

function uint32(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) * 0x1000000 + (bytes[offset + 1] ?? 0) * 0x10000 +
    (bytes[offset + 2] ?? 0) * 0x100 + (bytes[offset + 3] ?? 0);
}

function uint32Le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) + (bytes[offset + 1] ?? 0) * 0x100 +
    (bytes[offset + 2] ?? 0) * 0x10000 + (bytes[offset + 3] ?? 0) * 0x1000000;
}

function crc32(bytes: Uint8Array, start: number, end: number): number {
  let crc = 0xffffffff;
  for (let offset = start; offset < end; offset += 1) {
    crc ^= bytes[offset] ?? 0;
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

async function validPng(bytes: Uint8Array): Promise<boolean> {
  if (bytes.length < 45 || uint32(bytes, 8) !== 13 || !has(bytes, 12, [73, 72, 68, 82])) return false;
  const width = uint32(bytes, 16);
  const height = uint32(bytes, 20);
  const bitDepth = bytes[24] ?? 0;
  const colorType = bytes[25] ?? 0;
  if (!width || !height || width > 0x7fffffff || height > 0x7fffffff || width * height > MAX_IMAGE_PIXELS ||
    bytes[26] !== 0 || bytes[27] !== 0 || (bytes[28] ?? 2) > 1) return false;
  const depths: Record<number, readonly number[]> = {
    0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16],
  };
  if (!depths[colorType]?.includes(bitDepth)) return false;
  const channels: Record<number, number> = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const idat: Uint8Array[] = [];
  let sawHeader = false;
  let sawPalette = false;
  let sawImageData = false;
  let idatEnded = false;
  let sawEnd = false;
  let paletteEntries = 0;
  for (let offset = 8; offset <= bytes.length - 12;) {
    const length = uint32(bytes, offset);
    const dataStart = offset + 8;
    const end = dataStart + length;
    const chunkEnd = end + 4;
    if (chunkEnd > bytes.length) return false;
    const type = String.fromCharCode(bytes[offset + 4] ?? 0, bytes[offset + 5] ?? 0,
      bytes[offset + 6] ?? 0, bytes[offset + 7] ?? 0);
    if (!/^[A-Za-z]{4}$/.test(type) || ((bytes[offset + 6] ?? 0) & 32) !== 0 ||
      crc32(bytes, offset + 4, end) !== uint32(bytes, end)) return false;
    if (!sawHeader) {
      if (offset !== 8 || type !== 'IHDR') return false;
      sawHeader = true;
    } else if (type === 'IHDR') return false;
    if (type === 'PLTE') {
      if (sawPalette || sawImageData || length === 0 || length % 3 !== 0 || length > 768) return false;
      paletteEntries = length / 3;
      if (colorType === 3 && paletteEntries > 2 ** bitDepth) return false;
      sawPalette = true;
    } else if (type === 'IDAT') {
      if (idatEnded) return false;
      sawImageData = true;
      idat.push(bytes.subarray(dataStart, end));
    } else if (type === 'IEND') {
      if (length !== 0 || chunkEnd !== bytes.length) return false;
      sawEnd = true;
      break;
    } else if (type !== 'IHDR' && (bytes[offset + 4] ?? 0) < 97) {
      return false;
    }
    if (sawImageData && type !== 'IDAT') idatEnded = true;
    if (type === 'IEND') break;
    offset = chunkEnd;
  }
  if (!sawEnd || !sawImageData || colorType === 3 && !sawPalette) return false;

  const bitsPerPixel = (channels[colorType] ?? 0) * bitDepth;
  const interlace = bytes[28] ?? 0;
  const passStarts = interlace === 0
    ? [{ x: 0, y: 0, dx: 1, dy: 1 }]
    : [
      { x: 0, y: 0, dx: 8, dy: 8 }, { x: 4, y: 0, dx: 8, dy: 8 },
      { x: 0, y: 4, dx: 4, dy: 8 }, { x: 2, y: 0, dx: 4, dy: 4 },
      { x: 0, y: 2, dx: 2, dy: 4 }, { x: 1, y: 0, dx: 2, dy: 2 },
      { x: 0, y: 1, dx: 1, dy: 2 },
    ];
  const passes: Array<{ rows: number; stride: number }> = [];
  let expected = 0;
  for (const pass of passStarts) {
    if (width <= pass.x || height <= pass.y) continue;
    const passWidth = Math.ceil((width - pass.x) / pass.dx);
    const rows = Math.ceil((height - pass.y) / pass.dy);
    const stride = 1 + Math.ceil(passWidth * bitsPerPixel / 8);
    expected += rows * stride;
    if (!Number.isSafeInteger(expected)) return false;
    passes.push({ rows, stride });
  }

  // Stream-inflate IDAT scanlines in bounded chunks so large compressible screenshots
  // (e.g. 7680x4320 RGBA) are validated without materializing a >100 MiB raw buffer.
  return new Promise<boolean>((resolve) => {
    const inflater = createInflate({ chunkSize: 64 * 1024 });
    let passIndex = 0;
    let rowInPass = 0;
    let offsetInRow = 0;
    let totalInflated = 0;
    let settled = false;

    const finish = (ok: boolean) => {
      if (settled) return;
      settled = true;
      inflater.destroy();
      resolve(ok);
    };

    inflater.on('data', (chunk: Buffer) => {
      if (settled) return;
      totalInflated += chunk.length;
      if (totalInflated > expected) {
        finish(false);
        return;
      }
      let cursor = 0;
      while (cursor < chunk.length && passIndex < passes.length) {
        const currentPass = passes[passIndex]!;
        if (offsetInRow === 0) {
          if ((chunk[cursor] ?? 5) > 4) {
            finish(false);
            return;
          }
        }
        const step = Math.min(currentPass.stride - offsetInRow, chunk.length - cursor);
        cursor += step;
        offsetInRow += step;
        if (offsetInRow === currentPass.stride) {
          offsetInRow = 0;
          rowInPass += 1;
          if (rowInPass === currentPass.rows) {
            rowInPass = 0;
            passIndex += 1;
          }
        }
      }
    });
    inflater.on('error', () => finish(false));
    inflater.on('end', () => finish(totalInflated === expected && passIndex === passes.length && rowInPass === 0 && offsetInRow === 0));

    for (const part of idat) {
      if (settled) return;
      if (part.length > 0) inflater.write(part);
    }
    if (!settled) inflater.end();
  });
}

interface JpegComponent { h: number; v: number; dc: number; ac: number; table: number }

function jpegHuffman(bytes: Uint8Array, start: number, length: number): Map<number, Map<number, number>> | undefined {
  const result = new Map<number, Map<number, number>>();
  const end = start + length;
  let offset = start;
  while (offset < end) {
    const id = bytes[offset++] ?? 0;
    if ((id >> 4) > 1 || (id & 15) > 3 || offset + 16 > end) return undefined;
    const counts = bytes.subarray(offset, offset + 16);
    offset += 16;
    const entries = counts.reduce((sum, value) => sum + value, 0);
    if (entries > 256 || offset + entries > end) return undefined;
    const table = new Map<number, number>();
    let code = 0;
    let symbolOffset = offset;
    for (let size = 1; size <= 16; size += 1) {
      for (let count = counts[size - 1] ?? 0; count > 0; count -= 1) {
        if (code >= 2 ** size) return undefined;
        table.set(code * 0x100 + size, bytes[symbolOffset++] ?? 0);
        code += 1;
      }
      code *= 2;
    }
    if (result.has(id)) return undefined;
    result.set(id, table);
    offset = symbolOffset;
  }
  return offset === end ? result : undefined;
}

function jpegMarkerEnd(bytes: Uint8Array, markerOffset: number): number {
  if (markerOffset + 4 > bytes.length) return -1;
  const length = (bytes[markerOffset + 2] ?? 0) * 0x100 + (bytes[markerOffset + 3] ?? 0);
  const end = markerOffset + 2 + length;
  return length >= 2 && end <= bytes.length ? end : -1;
}

function jpegReceive(data: Uint8Array, bit: number, count: number): number | undefined {
  if (count < 0 || count > 11 || bit + count > data.length * 8) return undefined;
  let value = 0;
  for (let index = 0; index < count; index += 1) value = value * 2 +
    ((data[(bit + index) >> 3] ?? 0) >> (7 - ((bit + index) & 7)) & 1);
  return value;
}

function jpegSymbol(data: Uint8Array, state: { bit: number }, table: Map<number, number>): number | undefined {
  let code = 0;
  for (let length = 1; length <= 16; length += 1) {
    if (state.bit >= data.length * 8) return undefined;
    code = code * 2 + ((data[state.bit >> 3] ?? 0) >> (7 - (state.bit & 7)) & 1);
    state.bit += 1;
    const symbol = table.get(code * 0x100 + length);
    if (symbol !== undefined) return symbol;
  }
  return undefined;
}

function validJpegEntropy(
  entropy: Uint8Array,
  width: number,
  height: number,
  scan: JpegComponent[],
  components: Map<number, JpegComponent>,
  dcTables: Map<number, Map<number, number>>,
  acTables: Map<number, Map<number, number>>,
): boolean {
  if (scan.length === 0) return false;
  let maxH = 1;
  let maxV = 1;
  for (const component of components.values()) { maxH = Math.max(maxH, component.h); maxV = Math.max(maxV, component.v); }
  const interleaved = scan.length > 1;
  const first = scan[0];
  const mcuRows = interleaved
    ? Math.ceil(height / (8 * maxV))
    : Math.ceil(height / (8 * (first?.v ?? 1)));
  const mcuColumns = interleaved
    ? Math.ceil(width / (8 * maxH))
    : Math.ceil(width / (8 * (first?.h ?? 1)));
  const state = { bit: 0 };
  for (let mcu = 0; mcu < mcuRows * mcuColumns; mcu += 1) {
    for (const component of scan) {
      const dc = dcTables.get(component.dc);
      const ac = acTables.get(component.ac);
      if (!dc || !ac) return false;
      const blocks = interleaved ? component.h * component.v : 1;
      for (let block = 0; block < blocks; block += 1) {
        const dcSymbol = jpegSymbol(entropy, state, dc);
        if (dcSymbol === undefined || dcSymbol > 11 || jpegReceive(entropy, state.bit, dcSymbol) === undefined) return false;
        state.bit += dcSymbol;
        let coefficients = 1;
        while (coefficients < 64) {
          const acSymbol = jpegSymbol(entropy, state, ac);
          if (acSymbol === undefined) return false;
          const run = acSymbol >> 4;
          const size = acSymbol & 15;
          if (acSymbol === 0) break;
          if (acSymbol === 0xf0) {
            coefficients += 16;
            if (coefficients > 64) return false;
            continue;
          }
          if (size === 0 || coefficients + run + 1 > 64 ||
            jpegReceive(entropy, state.bit, size) === undefined) return false;
          state.bit += size;
          coefficients += run + 1;
        }
      }
    }
  }
  while (state.bit < entropy.length * 8) {
    if (((entropy[state.bit >> 3] ?? 0) >> (7 - (state.bit & 7)) & 1) === 0) return false;
    state.bit += 1;
  }
  return true;
}

function validJpeg(bytes: Uint8Array): boolean {
  const dcTables = new Map<number, Map<number, number>>();
  const acTables = new Map<number, Map<number, number>>();
  const quantTables = new Set<number>();
  let width = 0;
  let height = 0;
  let progressive = false;
  let frameComponents = new Map<number, JpegComponent>();
  let sawScan = false;
  let offset = 2;
  while (offset < bytes.length) {
    if (bytes[offset] !== 0xff) return false;
    while (offset < bytes.length && bytes[offset] === 0xff) offset += 1;
    const marker = bytes[offset++] ?? 0;
    if (marker === 0xd9) return sawScan && offset === bytes.length && frameComponents.size > 0;
    if (marker === 0x00 || marker === 0x01 || marker >= 0xd0 && marker <= 0xd7) return false;
    const markerEnd = jpegMarkerEnd(bytes, offset - 2);
    if (markerEnd < 0) return false;
    const data = offset + 2;
    if (marker === 0xda) {
      if (!height || !width || data + 2 > markerEnd) return false;
      const count = bytes[data] ?? 0;
      if (count === 0 || count > 4 || data + 1 + count * 2 + 3 !== markerEnd) return false;
      const scan: JpegComponent[] = [];
      for (let index = 0; index < count; index += 1) {
        const component = frameComponents.get(bytes[data + 1 + index * 2] ?? 0);
        const selector = bytes[data + 2 + index * 2] ?? 0;
        if (!component || (selector >> 4) > 3 || (selector & 15) > 3) return false;
        if (!progressive) {
          if (!dcTables.has(selector >> 4) || !acTables.has(selector & 15)) return false;
          component.dc = selector >> 4;
          component.ac = selector & 15;
          scan.push(component);
        }
      }
      offset = markerEnd;
      const entropyStart = offset;
      const entropyChunks: Uint8Array[] = [];
      let plainStart = offset;
      while (offset < bytes.length) {
        if (bytes[offset] !== 0xff) { offset += 1; continue; }
        entropyChunks.push(bytes.subarray(plainStart, offset));
        if (bytes[offset + 1] === 0x00) {
          entropyChunks.push(Uint8Array.of(0xff));
          offset += 2;
        } else if (bytes[offset + 1] === 0xff) {
          offset += 1;
        } else if ((bytes[offset + 1] ?? 0) >= 0xd0 && (bytes[offset + 1] ?? 0) <= 0xd7) {
          offset += 2;
        } else {
          plainStart = offset;
          break;
        }
        plainStart = offset;
      }
      if (offset === entropyStart || offset + 2 > bytes.length) return false;
      entropyChunks.push(bytes.subarray(plainStart, offset));
      const entropyLength = entropyChunks.reduce((total, chunk) => total + chunk.length, 0);
      if (entropyLength > ATTACHMENT_MAX_BYTES) return false;
      const entropy = new Uint8Array(entropyLength);
      let entropyOffset = 0;
      for (const chunk of entropyChunks) { entropy.set(chunk, entropyOffset); entropyOffset += chunk.length; }
      if (!progressive && !validJpegEntropy(entropy, width, height, scan,
        frameComponents, dcTables, acTables)) return false;
      sawScan = true;
      continue;
    }
    if (marker === 0xdb) {
      let tableOffset = data;
      while (tableOffset < markerEnd) {
        const info = bytes[tableOffset++] ?? 0;
        const precision = info >> 4;
        const id = info & 15;
        if (precision > 1 || id > 3 || quantTables.has(id) || tableOffset + 64 * (precision + 1) > markerEnd) return false;
        quantTables.add(id);
        tableOffset += 64 * (precision + 1);
        for (let index = 64 * precision; index < 64 * (precision + 1); index += 1) {
          if (bytes[tableOffset - 64 * (precision + 1) + index] === 0) return false;
        }
      }
    } else if (marker === 0xc4) {
      const parsed = jpegHuffman(bytes, data, markerEnd - data);
      if (!parsed) return false;
      for (const [id, table] of parsed) {
        if (id < 16) dcTables.set(id, table); else acTables.set(id - 16, table);
      }
    } else if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      if (![0xc0, 0xc1, 0xc2].includes(marker) || frameComponents.size || markerEnd - data < 6) return false;
      progressive = marker === 0xc2;
      height = (bytes[data + 1] ?? 0) * 256 + (bytes[data + 2] ?? 0);
      width = (bytes[data + 3] ?? 0) * 256 + (bytes[data + 4] ?? 0);
      if (bytes[data] !== 8 || height === 0 || width === 0 || width * height > 64 * 1024 * 1024) return false;
      const count = bytes[data + 5] ?? 0;
      if (!count || count > 4 || data + 6 + count * 3 !== markerEnd) return false;
      for (let index = 0; index < count; index += 1) {
        const identifier = bytes[data + 6 + index * 3] ?? 0;
        const sampling = bytes[data + 7 + index * 3] ?? 0;
        const table = bytes[data + 8 + index * 3] ?? 0;
        if (frameComponents.has(identifier) || !((sampling >> 4) >= 1 && (sampling >> 4) <= 4) ||
          !(sampling & 15) || (sampling & 15) > 4 || !quantTables.has(table)) return false;
        frameComponents.set(identifier, { h: sampling >> 4, v: sampling & 15, dc: 0, ac: 0, table });
      }
    } else if (marker === 0xd8) {
      return false;
    }
    offset = markerEnd;
  }
  return false;
}

function readGifSubBlocks(bytes: Uint8Array, offset: number): { end: number; data: Uint8Array } | undefined {
  const blocks: Uint8Array[] = [];
  let length = 0;
  for (;;) {
    if (offset >= bytes.length) return undefined;
    const size = bytes[offset++] ?? 0;
    if (size === 0) break;
    if (offset + size > bytes.length) return undefined;
    blocks.push(bytes.subarray(offset, offset + size));
    length += size;
    offset += size;
  }
  const data = new Uint8Array(length);
  let destination = 0;
  for (const block of blocks) { data.set(block, destination); destination += block.length; }
  return { end: offset, data };
}

function validGifLzw(data: Uint8Array, minimumCodeSize: number, expectedPixels: number): boolean {
  if (minimumCodeSize < 2 || minimumCodeSize > 8 || expectedPixels > 64 * 1024 * 1024) return false;
  const clear = 1 << minimumCodeSize;
  const end = clear + 1;
  let next = end + 1;
  let codeSize = minimumCodeSize + 1;
  let bit = 0;
  let previousLength = 0;
  let pixels = 0;
  let previousCode: number | undefined;
  let sawClear = false;
  const lengths = new Uint16Array(4096);
  for (let code = 0; code < clear; code += 1) lengths[code] = 1;
  while (bit + codeSize <= data.length * 8) {
    let code = 0;
    for (let index = 0; index < codeSize; index += 1) code |= ((data[(bit + index) >> 3] ?? 0) >> ((bit + index) & 7) & 1) << index;
    bit += codeSize;
    if (code === clear) {
      next = end + 1;
      codeSize = minimumCodeSize + 1;
      previousLength = 0;
      previousCode = undefined;
      sawClear = true;
      continue;
    }
    if (code === end) return sawClear && pixels === expectedPixels;
    if (!sawClear || code > next) return false;
    const outputLength = code < clear ? 1 : code < next ? (lengths[code] ?? 0) :
      code === next && previousCode !== undefined ? previousLength + 1 : 0;
    if (outputLength === 0) return false;
    pixels += outputLength;
    if (pixels > expectedPixels) return false;
    if (previousLength) {
      if (next < 4096) lengths[next] = previousLength + 1;
      next = Math.min(next + 1, 4096);
      if (next === 1 << codeSize && codeSize < 12) codeSize += 1;
    }
    previousLength = outputLength;
    previousCode = code;
  }
  return false;
}

function validGif(bytes: Uint8Array): boolean {
  if (bytes.length < 14) return false;
  const width = (bytes[6] ?? 0) + (bytes[7] ?? 0) * 256;
  const height = (bytes[8] ?? 0) + (bytes[9] ?? 0) * 256;
  if (!width || !height) return false;
  let offset = 13;
  let hasPalette = false;
  if ((bytes[10] ?? 0) & 0x80) {
    hasPalette = true;
    offset += 3 * (1 << (((bytes[10] ?? 0) & 7) + 1));
  }
  if (offset > bytes.length) return false;
  let sawImage = false;
  while (offset < bytes.length) {
    const introducer = bytes[offset++] ?? 0;
    if (introducer === 0x3b) return sawImage && offset === bytes.length;
    if (introducer === 0x21) {
      if (offset >= bytes.length) return false;
      offset += 1;
      const blocks = readGifSubBlocks(bytes, offset);
      if (!blocks) return false;
      offset = blocks.end;
    } else if (introducer === 0x2c) {
      if (offset + 9 > bytes.length) return false;
      const left = (bytes[offset] ?? 0) + (bytes[offset + 1] ?? 0) * 256;
      const top = (bytes[offset + 2] ?? 0) + (bytes[offset + 3] ?? 0) * 256;
      const imageWidth = (bytes[offset + 4] ?? 0) + (bytes[offset + 5] ?? 0) * 256;
      const imageHeight = (bytes[offset + 6] ?? 0) + (bytes[offset + 7] ?? 0) * 256;
      const packed = bytes[offset + 8] ?? 0;
      offset += 9;
      if (!imageWidth || !imageHeight || left + imageWidth > width || top + imageHeight > height) return false;
      const hasLocalPalette = (packed & 0x80) !== 0;
      if (hasLocalPalette) offset += 3 * (1 << ((packed & 7) + 1));
      if (!hasPalette && !hasLocalPalette) return false;
      if (offset >= bytes.length) return false;
      const minimumCodeSize = bytes[offset++] ?? 0;
      const blocks = readGifSubBlocks(bytes, offset);
      if (!blocks || !validGifLzw(blocks.data, minimumCodeSize, imageWidth * imageHeight)) return false;
      offset = blocks.end;
      sawImage = true;
    } else return false;
  }
  return false;
}

function uint24Le(bytes: Uint8Array, offset: number): number {
  return (bytes[offset] ?? 0) + (bytes[offset + 1] ?? 0) * 0x100 + (bytes[offset + 2] ?? 0) * 0x10000;
}

function validWebpAnmfFrame(
  bytes: Uint8Array,
  dataStart: number,
  length: number,
  canvasWidth: number,
  canvasHeight: number,
): number | undefined {
  if (length < 24) return undefined;
  const frameX = uint24Le(bytes, dataStart) * 2;
  const frameY = uint24Le(bytes, dataStart + 3) * 2;
  const frameWidth = uint24Le(bytes, dataStart + 6) + 1;
  const frameHeight = uint24Le(bytes, dataStart + 9) + 1;
  if (frameX + frameWidth > canvasWidth || frameY + frameHeight > canvasHeight) return undefined;
  if (((bytes[dataStart + 15] ?? 0) & 0xfc) !== 0) return undefined;
  let offset = dataStart + 16;
  const frameEnd = dataStart + length;
  let sawAlpha = false;
  let imageChunks = 0;
  while (offset + 8 <= frameEnd) {
    const subType = String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0,
      bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0);
    const subLen = uint32Le(bytes, offset + 4);
    const subStart = offset + 8;
    const subEnd = subStart + subLen;
    const subPadded = subEnd + (subLen & 1);
    if (subLen === 0 || subEnd > frameEnd || subPadded > frameEnd) return undefined;
    if ((subLen & 1) && bytes[subEnd] !== 0) return undefined;
    if (subType === 'ALPH') {
      if (sawAlpha || imageChunks !== 0) return undefined;
      sawAlpha = true;
    } else if (subType === 'VP8 ' || subType === 'VP8L') {
      imageChunks += 1;
      if (imageChunks > 1) return undefined;
      if (subType === 'VP8 ' && bytes[subStart] === 0xff) return undefined;
    } else {
      return undefined;
    }
    offset = subPadded;
  }
  return offset === frameEnd && imageChunks === 1 ? frameWidth * frameHeight : undefined;
}

function validWebp(bytes: Uint8Array): boolean {
  const riffLength = 8 + uint32Le(bytes, 4);
  if (bytes.length < 20 || riffLength !== bytes.length || riffLength % 2 !== 0) return false;
  let offset = 12;
  let imageChunks = 0;
  let sawExtended = false;
  let sawAlpha = false;
  let sawLossless = false;
  let alphaRequired = false;
  let animationRequired = false;
  let sawAnim = false;
  let frameCount = 0;
  let totalAnimationPixels = 0;
  let canvasWidth = 0;
  let canvasHeight = 0;
  while (offset + 8 <= bytes.length) {
    const type = String.fromCharCode(bytes[offset] ?? 0, bytes[offset + 1] ?? 0,
      bytes[offset + 2] ?? 0, bytes[offset + 3] ?? 0);
    const length = uint32Le(bytes, offset + 4);
    const dataStart = offset + 8;
    const end = dataStart + length;
    const paddedEnd = end + (length & 1);
    if (!['VP8 ', 'VP8L', 'VP8X', 'ALPH', 'ANIM', 'ANMF', 'ICCP', 'EXIF', 'XMP '].includes(type) ||
      end > bytes.length || paddedEnd > bytes.length || length === 0) return false;
    if (length & 1 && bytes[end] !== 0) return false;
    if (type === 'VP8X') {
      if (offset !== 12 || sawExtended || length !== 10 || ((bytes[dataStart] ?? 0) & 0xc1) !== 0) return false;
      sawExtended = true;
      alphaRequired = ((bytes[dataStart] ?? 0) & 0x10) !== 0;
      animationRequired = ((bytes[dataStart] ?? 0) & 0x02) !== 0;
      canvasWidth = uint24Le(bytes, dataStart + 4) + 1;
      canvasHeight = uint24Le(bytes, dataStart + 7) + 1;
      if (canvasWidth * canvasHeight > MAX_IMAGE_PIXELS) return false;
    } else if (type === 'VP8 ' || type === 'VP8L') {
      if (animationRequired) return false;
      imageChunks += 1;
      if (imageChunks > 1) return false;
      if (type === 'VP8 ' && bytes[dataStart] === 0xff) return false;
      if (type === 'VP8L') sawLossless = true;
    } else if (type === 'ALPH') {
      if (animationRequired || !sawExtended || !alphaRequired || sawAlpha || imageChunks !== 0) return false;
      sawAlpha = true;
    } else if (type === 'ANIM') {
      if (!animationRequired || sawAnim || frameCount > 0 || length !== 6) return false;
      sawAnim = true;
    } else if (type === 'ANMF') {
      if (!animationRequired || !sawAnim) return false;
      const framePixels = validWebpAnmfFrame(bytes, dataStart, length, canvasWidth, canvasHeight);
      if (framePixels === undefined) return false;
      frameCount += 1;
      totalAnimationPixels += framePixels;
      if (frameCount > 1000 || totalAnimationPixels > MAX_IMAGE_PIXELS) return false;
    }
    offset = paddedEnd;
  }
  if (offset !== bytes.length) return false;
  if (animationRequired) return sawAnim && frameCount > 0;
  return imageChunks === 1 && (!alphaRequired || sawAlpha || sawLossless);
}

async function detectDecodedAttachmentMimeType(bytes: Uint8Array): Promise<AttachmentMimeType | undefined> {
  if (has(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return (await validPng(bytes)) ? 'image/png' : undefined;
  }
  if (has(bytes, 0, [0xff, 0xd8]) && bytes.length >= 11 && has(bytes, bytes.length - 2, [0xff, 0xd9])) {
    return validJpeg(bytes) ? 'image/jpeg' : undefined;
  }
  const gifHeader = has(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    has(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61]);
  if (gifHeader) {
    return validGif(bytes) ? 'image/gif' : undefined;
  }
  if (has(bytes, 0, [0x52, 0x49, 0x46, 0x46]) && has(bytes, 8, [0x57, 0x45, 0x42, 0x50]) && bytes.length >= 16) {
    return validWebp(bytes) ? 'image/webp' : undefined;
  }
  return undefined;
}

export async function validateAttachmentImage(
  bytes: Uint8Array,
  declaredMimeType: string,
): Promise<{ mimeType: AttachmentMimeType; sizeBytes: number; contentDigest: string }> {
  if (bytes.byteLength === 0 || bytes.byteLength > ATTACHMENT_MAX_BYTES) throw new AttachmentValidationError('ATTACHMENT_TOO_LARGE');
  if (!attachmentMimeTypes.includes(declaredMimeType as AttachmentMimeType)) {
    throw new AttachmentValidationError('ATTACHMENT_UNSUPPORTED_TYPE');
  }
  return withValidationSlot(async () => {
    const detected = await detectDecodedAttachmentMimeType(bytes);
    if (!detected) throw new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE');
    if (detected !== declaredMimeType) throw new AttachmentValidationError('ATTACHMENT_TYPE_MISMATCH');
    try {
      // Decode every tile/frame through sharp's streaming stats pipeline without materializing a full raw pixel buffer.
      await sharp(Buffer.from(bytes), {
        animated: true,
        sequentialRead: true,
        failOn: 'error',
        limitInputPixels: MAX_IMAGE_PIXELS,
      }).stats();
    } catch {
      throw new AttachmentValidationError('ATTACHMENT_INVALID_IMAGE');
    }
    return {
      mimeType: detected,
      sizeBytes: bytes.byteLength,
      contentDigest: createHash('sha256').update(bytes).digest('hex'),
    };
  });
}
