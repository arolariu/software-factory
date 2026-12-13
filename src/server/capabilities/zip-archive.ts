import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';

export interface ZipLimits {
  maxArchiveBytes: number;
  maxFiles: number;
  maxFileBytes: number;
  maxUnpackedBytes: number;
  maxPathBytes: number;
}

export interface ZipEntry {
  path: string;
  bytes: Uint8Array;
  mode: '100644' | '100755';
}

export class ZipArchiveError extends Error {
  readonly code: string;
  readonly path: string | undefined;

  constructor(code: string, message: string, path?: string) {
    super(message);
    this.code = code;
    this.path = path;
  }
}

export const defaultZipLimits: ZipLimits = {
  maxArchiveBytes: 10_485_760,
  maxFiles: 500,
  maxFileBytes: 5_242_880,
  maxUnpackedBytes: 26_214_400,
  maxPathBytes: 200,
};

const SIG_LOCAL = 0x04034b50;
const SIG_CENTRAL = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const utf8Decoder = new TextDecoder('utf-8', { fatal: true });
const utf8Encoder = new TextEncoder();

function findEocd(buf: Uint8Array, view: DataView): number {
  const minOffset = Math.max(0, buf.length - 65_557);
  for (let offset = buf.length - 22; offset >= minOffset; offset--) {
    if (view.getUint32(offset, true) === SIG_EOCD) {
      const commentLen = view.getUint16(offset + 20, true);
      if (offset + 22 + commentLen === buf.length) return offset;
    }
  }
  throw new ZipArchiveError('ARCHIVE_INVALID', 'ZIP end-of-central-directory record not found.');
}

function normalizeEntryPath(raw: string, maxPathBytes: number): { path: string; isDir: boolean } {
  const isDir = raw.endsWith('/');
  const trimmed = isDir ? raw.slice(0, -1) : raw;
  if (trimmed === '' && isDir) return { path: '', isDir: true };
  if (trimmed.startsWith('/') || trimmed.includes('\\') || /^[A-Za-z]:/.test(trimmed) || /[\u0000-\u001F\u007F]/.test(trimmed)) {
    throw new ZipArchiveError('UNSAFE_PATH', `Unsafe archive path: ${raw}`, raw);
  }
  const normalized = trimmed.normalize('NFC');
  const segments = normalized.split('/');
  if (segments.length > 16 || segments.some((s) => s === '' || s === '.' || s === '..')) {
    throw new ZipArchiveError('UNSAFE_PATH', `Unsafe archive path: ${raw}`, raw);
  }
  if (utf8Encoder.encode(normalized).length > maxPathBytes) {
    throw new ZipArchiveError('UNSAFE_PATH', `Archive path exceeds ${maxPathBytes} bytes: ${raw}`, raw);
  }
  return { path: normalized, isDir };
}

const RESERVED_PLUGIN_ROOTS = new Set(['com.github.copilot', 'skills', 'scripts', 'docs']);

function stripSharedRoot(entries: ZipEntry[]): ZipEntry[] {
  if (entries.length === 0) return entries;
  const firstSlash = entries[0]!.path.indexOf('/');
  if (firstSlash <= 0) return entries;
  const rootSegment = entries[0]!.path.slice(0, firstSlash);
  if (RESERVED_PLUGIN_ROOTS.has(rootSegment.toLowerCase())) return entries;
  const prefix = `${rootSegment}/`;
  if (entries.every((e) => e.path.startsWith(prefix) && e.path.length > prefix.length)) {
    return entries.map((e) => ({ ...e, path: e.path.slice(prefix.length) }));
  }
  return entries;
}

export function readZipArchive(archive: Uint8Array, overrides: Partial<ZipLimits> = {}): ZipEntry[] {
  const limits: ZipLimits = { ...defaultZipLimits, ...overrides };
  if (archive.length > limits.maxArchiveBytes) {
    throw new ZipArchiveError('TOO_LARGE', `Archive exceeds ${limits.maxArchiveBytes} bytes.`);
  }
  if (archive.length < 22) {
    throw new ZipArchiveError('ARCHIVE_INVALID', 'Archive is too small to be a valid ZIP.');
  }

  const view = new DataView(archive.buffer, archive.byteOffset, archive.byteLength);
  const eocdOffset = findEocd(archive, view);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  if (centralOffset + centralSize > eocdOffset) {
    throw new ZipArchiveError('ARCHIVE_INVALID', 'ZIP central directory exceeds archive bounds.');
  }

  const rawEntries: ZipEntry[] = [];
  let cursor = centralOffset;
  let totalUnpacked = 0;

  for (let i = 0; i < entryCount; i++) {
    if (cursor + 46 > centralOffset + centralSize || view.getUint32(cursor, true) !== SIG_CENTRAL) {
      throw new ZipArchiveError('ARCHIVE_INVALID', 'Malformed ZIP central directory entry.');
    }
    const creator = view.getUint16(cursor + 4, true) >>> 8;
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const expectedCrc = view.getUint32(cursor + 16, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLen = view.getUint16(cursor + 28, true);
    const extraLen = view.getUint16(cursor + 30, true);
    const commentLen = view.getUint16(cursor + 32, true);
    const extAttr = view.getUint32(cursor + 38, true);
    const localOffset = view.getUint32(cursor + 42, true);

    const nameEnd = cursor + 46 + nameLen;
    if (nameEnd + extraLen + commentLen > centralOffset + centralSize) {
      throw new ZipArchiveError('ARCHIVE_INVALID', 'ZIP entry metadata exceeds central directory.');
    }
    const rawNameBytes = archive.subarray(cursor + 46, nameEnd);
    let rawName: string;
    try {
      rawName = utf8Decoder.decode(rawNameBytes);
    } catch {
      throw new ZipArchiveError('UNSAFE_PATH', 'Archive entry name is not valid UTF-8.');
    }
    cursor = nameEnd + extraLen + commentLen;

    if ((flags & 0x0001) !== 0) {
      throw new ZipArchiveError('ENCRYPTED_NOT_ALLOWED', `Encrypted ZIP entry not allowed: ${rawName}`, rawName);
    }

    const isPosixCreator = creator === 3 || creator === 19;
    const unixMode = (extAttr >>> 16) & 0o170000;
    if (isPosixCreator && unixMode !== 0 && unixMode !== 0o100000 && unixMode !== 0o040000) {
      throw new ZipArchiveError('LINK_NOT_ALLOWED', `Unsupported special file or symlink not allowed: ${rawName}`, rawName);
    }

    const { path, isDir } = normalizeEntryPath(rawName, limits.maxPathBytes);
    if (isDir || path === '') continue;

    if (rawEntries.length >= limits.maxFiles) {
      throw new ZipArchiveError('TOO_MANY_FILES', `Archive exceeds ${limits.maxFiles} files.`);
    }
    if (method !== 0 && method !== 8) {
      throw new ZipArchiveError('COMPRESSION_UNSUPPORTED', `Unsupported compression method ${method} for ${path}`, path);
    }
    if (method === 0 && compressedSize !== uncompressedSize) {
      throw new ZipArchiveError('ARCHIVE_INVALID', `Stored entry size mismatch for ${path}`, path);
    }
    if (uncompressedSize > limits.maxFileBytes || totalUnpacked + uncompressedSize > limits.maxUnpackedBytes) {
      throw new ZipArchiveError('TOO_LARGE', `Archive entry exceeds unpacked size limits: ${path}`, path);
    }
    if (localOffset + 30 > centralOffset || view.getUint32(localOffset, true) !== SIG_LOCAL) {
      throw new ZipArchiveError('ARCHIVE_INVALID', `Invalid local header for ${path}`, path);
    }
    const localFlags = view.getUint16(localOffset + 6, true);
    const localMethod = view.getUint16(localOffset + 8, true);
    const localCrc = view.getUint32(localOffset + 14, true);
    const localCompressedSize = view.getUint32(localOffset + 18, true);
    const localUncompressedSize = view.getUint32(localOffset + 22, true);
    const localNameLen = view.getUint16(localOffset + 26, true);
    const localExtraLen = view.getUint16(localOffset + 28, true);
    if ((localFlags & 0x0001) !== 0) {
      throw new ZipArchiveError('ENCRYPTED_NOT_ALLOWED', `Encrypted ZIP entry not allowed: ${path}`, path);
    }
    if (localMethod !== method || localNameLen !== rawNameBytes.length) {
      throw new ZipArchiveError('ARCHIVE_INVALID', `Local header mismatch for ${path}`, path);
    }
    const hasDataDescriptor = (localFlags & 0x0008) !== 0;
    if (!hasDataDescriptor && (
      localCrc !== expectedCrc ||
      localCompressedSize !== compressedSize ||
      localUncompressedSize !== uncompressedSize
    )) {
      throw new ZipArchiveError('ARCHIVE_INVALID', `Local header metadata mismatch for ${path}`, path);
    }
    const localNameStart = localOffset + 30;
    const localNameEnd = localNameStart + localNameLen;
    if (localNameEnd > centralOffset || Buffer.compare(archive.subarray(localNameStart, localNameEnd), rawNameBytes) !== 0) {
      throw new ZipArchiveError('ARCHIVE_INVALID', `Local header filename mismatch for ${path}`, path);
    }

    const dataStart = localNameEnd + localExtraLen;
    const dataEnd = dataStart + compressedSize;
    if (dataEnd > centralOffset) {
      throw new ZipArchiveError('ARCHIVE_INVALID', `Entry data exceeds archive bounds: ${path}`, path);
    }

    const payload = archive.subarray(dataStart, dataEnd);
    const remainingBudget = Math.min(limits.maxFileBytes, limits.maxUnpackedBytes - totalUnpacked);
    let data: Uint8Array;
    if (method === 0) {
      if (payload.length > remainingBudget) {
        throw new ZipArchiveError('TOO_LARGE', `Archive entry exceeds unpacked size limits: ${path}`, path);
      }
      data = Uint8Array.from(payload);
    } else {
      try {
        const inflated = inflateRawSync(payload, { maxOutputLength: Math.max(1, remainingBudget) });
        if (inflated.length > remainingBudget) {
          throw new ZipArchiveError('TOO_LARGE', `Archive entry exceeds unpacked size limits: ${path}`, path);
        }
        data = Uint8Array.from(inflated);
      } catch (error) {
        if (error instanceof ZipArchiveError) throw error;
        const code = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
        if (code === 'ERR_BUFFER_TOO_LARGE') {
          throw new ZipArchiveError('TOO_LARGE', `Archive entry exceeds unpacked size limits: ${path}`, path);
        }
        throw new ZipArchiveError('ARCHIVE_INVALID', `Failed to decompress ${path}`, path);
      }
    }

    if (data.length !== uncompressedSize) {
      throw new ZipArchiveError('ARCHIVE_INVALID', `Decompressed size mismatch for ${path}`, path);
    }
    if ((crc32(data) >>> 0) !== expectedCrc) {
      throw new ZipArchiveError('CRC_MISMATCH', `CRC-32 mismatch for ${path}`, path);
    }
    totalUnpacked += data.length;
    const isExecutable = isPosixCreator && (((extAttr >>> 16) & 0o111) !== 0);
    rawEntries.push({ path, bytes: data, mode: isExecutable ? '100755' : '100644' });
  }

  const stripped = stripSharedRoot(rawEntries);
  const seen = new Set<string>();
  for (const entry of stripped) {
    const key = entry.path.normalize('NFC').toLowerCase();
    if (seen.has(key)) {
      throw new ZipArchiveError('NAME_COLLISION', `Duplicate archive path ignoring case/normalization: ${entry.path}`, entry.path);
    }
    seen.add(key);
  }
  return stripped.sort((a, b) => Number(a.path > b.path) - Number(a.path < b.path));
}

export function writeZipArchive(entries: readonly ZipEntry[]): Uint8Array {
  const sorted = [...entries].sort((a, b) => Number(a.path > b.path) - Number(a.path < b.path));
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of sorted) {
    const nameBytes = utf8Encoder.encode(entry.path);
    const checksum = crc32(entry.bytes) >>> 0;
    const deflated = deflateRawSync(entry.bytes, { level: 6 });
    const useDeflate = deflated.length < entry.bytes.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : entry.bytes;
    const unixPermissions = entry.mode === '100755' ? 0o100755 : 0o100644;

    const local = new Uint8Array(30 + nameBytes.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, SIG_LOCAL, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, 0x0800, true); // UTF-8 filename flag
    lv.setUint16(8, method, true);
    lv.setUint32(14, checksum, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, entry.bytes.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, SIG_CENTRAL, true);
    cv.setUint16(4, 0x0314, true); // Unix + spec 2.0
    cv.setUint16(6, 20, true);
    cv.setUint16(8, 0x0800, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, checksum, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, entry.bytes.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(38, (unixPermissions << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, SIG_EOCD, true);
  ev.setUint16(8, sorted.length, true);
  ev.setUint16(10, sorted.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const out = new Uint8Array(offset + centralSize + eocd.length);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}
