import { deflateRawSync } from 'node:zlib';
import { expect, it } from 'vitest';
import { readZipArchive, writeZipArchive, ZipArchiveError, type ZipEntry } from './zip-archive.js';

const enc = (text: string) => new TextEncoder().encode(text);
const dec = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

// Builds a raw ZIP with custom entry metadata (flags, compression method, CRC, external attributes, raw path)
// so security guards can be tested against hostile crafted archives.
function buildCustomZip(entries: {
  name: string;
  data: Uint8Array;
  method?: number;
  flags?: number;
  crcOverride?: number;
  extAttr?: number;
  compress?: boolean;
}[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBytes = enc(entry.name);
    const method = entry.method ?? (entry.compress ? 8 : 0);
    const flags = entry.flags ?? 0x0800;
    const payload = entry.compress ? deflateRawSync(entry.data) : entry.data;
    const crc = entry.crcOverride ?? 0;

    const local = new Uint8Array(30 + nameBytes.length + payload.length);
    const lv = new DataView(local.buffer);
    lv.setUint32(0, 0x04034b50, true);
    lv.setUint16(4, 20, true);
    lv.setUint16(6, flags, true);
    lv.setUint16(8, method, true);
    lv.setUint32(14, crc >>> 0, true);
    lv.setUint32(18, payload.length, true);
    lv.setUint32(22, entry.data.length, true);
    lv.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    local.set(payload, 30 + nameBytes.length);
    localParts.push(local);

    const central = new Uint8Array(46 + nameBytes.length);
    const cv = new DataView(central.buffer);
    cv.setUint32(0, 0x02014b50, true);
    cv.setUint16(4, 0x0314, true); // Unix creator
    cv.setUint16(6, 20, true);
    cv.setUint16(8, flags, true);
    cv.setUint16(10, method, true);
    cv.setUint32(16, crc >>> 0, true);
    cv.setUint32(20, payload.length, true);
    cv.setUint32(24, entry.data.length, true);
    cv.setUint16(28, nameBytes.length, true);
    cv.setUint32(38, (entry.extAttr ?? 0o100644 << 16) >>> 0, true);
    cv.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);

    offset += local.length;
  }

  const centralSize = centralParts.reduce((s, p) => s + p.length, 0);
  const eocd = new Uint8Array(22);
  const ev = new DataView(eocd.buffer);
  ev.setUint32(0, 0x06054b50, true);
  ev.setUint16(8, entries.length, true);
  ev.setUint16(10, entries.length, true);
  ev.setUint32(12, centralSize, true);
  ev.setUint32(16, offset, true);

  const total = offset + centralSize + eocd.length;
  const out = new Uint8Array(total);
  let pos = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    out.set(part, pos);
    pos += part.length;
  }
  return out;
}

it('round-trips files, binary bytes, and executable modes deterministically', () => {
  const input: ZipEntry[] = [
    { path: 'scripts/run.sh', bytes: enc('#!/usr/bin/env bash\necho ok\n'), mode: '100755' },
    { path: 'assets/icon.bin', bytes: new Uint8Array([0, 1, 2, 255, 128]), mode: '100644' },
    { path: 'plugin.json', bytes: enc('{"name":"demo"}\n'), mode: '100644' },
  ];
  const a = writeZipArchive(input);
  const b = writeZipArchive([...input].reverse());
  expect(Buffer.compare(a, b)).toBe(0);

  const parsed = readZipArchive(a);
  expect(parsed.map((e) => ({ path: e.path, mode: e.mode }))).toEqual([
    { path: 'assets/icon.bin', mode: '100644' },
    { path: 'plugin.json', mode: '100644' },
    { path: 'scripts/run.sh', mode: '100755' },
  ]);
  expect(dec(parsed[2]!.bytes)).toContain('echo ok');
  expect([...parsed[0]!.bytes]).toEqual([0, 1, 2, 255, 128]);
});

it('strips a single shared top-level wrapper folder and ignores directory entries', () => {
  const archive = writeZipArchive([
    { path: 'acme-kit/plugin.json', bytes: enc('{"name":"acme-kit"}'), mode: '100644' },
    { path: 'acme-kit/skills/check/SKILL.md', bytes: enc('---\nname: check\ndescription: d\n---\n'), mode: '100644' },
  ]);
  const parsed = readZipArchive(archive);
  expect(parsed.map((e) => e.path)).toEqual(['plugin.json', 'skills/check/SKILL.md']);
});

it('keeps canonical single-directory plugin roots (skills/, com.github.copilot/, docs/, scripts/) intact on import', () => {
  for (const path of [
    'skills/semver/SKILL.md',
    'com.github.copilot/agents/planner.md',
    'com.github.copilot/hooks/pre.sh',
    'docs/only.md',
    'scripts/run.sh',
  ]) {
    const zip = writeZipArchive([{ path, bytes: enc('body'), mode: '100644' }]);
    expect(readZipArchive(zip).map((e) => e.path)).toEqual([path]);
  }
});

it('rejects local/central header mismatches, macOS symlinks, spoofed sizes, and handles exact maxUnpackedBytes budget cleanly', () => {
  // Local header filename mismatch (polyglot zip-slip)
  const good = writeZipArchive([{ path: 'docs/safe.md', bytes: enc('hello'), mode: '100644' }]);
  const tampered = Uint8Array.from(good);
  // Local filename starts at offset 30 ("docs/safe.md" -> overwrite with "../evil.md!!")
  tampered.set(enc('../evil.md!!'), 30);
  expect(() => readZipArchive(tampered)).toThrowError(expect.objectContaining({ code: 'ARCHIVE_INVALID' }));

  // macOS Darwin creator byte (19) symlink
  const macSymlink = buildCustomZip([{ name: 'mac-link.md', data: enc('/etc/passwd'), extAttr: 0o120777 << 16 }]);
  // Patch central directory creator byte at offset 4+1 (high byte of versionMadeBy) to 19
  const cdOffset = new DataView(macSymlink.buffer).getUint32(macSymlink.length - 6, true);
  macSymlink[cdOffset + 5] = 19;
  expect(() => readZipArchive(macSymlink)).toThrowError(expect.objectContaining({ code: 'LINK_NOT_ALLOWED' }));

  // Exact maxUnpackedBytes followed by a 0-byte deflated entry must NOT throw RangeError
  const exactBudget = buildCustomZip([
    { name: 'a.txt', data: enc('12345'), crcOverride: 0xcbf53a1c },
    { name: 'empty.txt', data: new Uint8Array(0), compress: true, crcOverride: 0 },
  ]);
  expect(readZipArchive(exactBudget, { maxUnpackedBytes: 5 }).map((e) => e.path)).toEqual(['a.txt', 'empty.txt']);
});

it('rejects corrupt archives, encrypted entries, unsupported compression, and bad CRCs', () => {
  expect(() => readZipArchive(enc('not a zip'))).toThrowError(ZipArchiveError);

  const encrypted = buildCustomZip([{ name: 'a.txt', data: enc('hi'), flags: 0x0001 }]);
  expect(() => readZipArchive(encrypted)).toThrowError(expect.objectContaining({ code: 'ENCRYPTED_NOT_ALLOWED' }));

  const weirdMethod = buildCustomZip([{ name: 'a.txt', data: enc('hi'), method: 99 }]);
  expect(() => readZipArchive(weirdMethod)).toThrowError(expect.objectContaining({ code: 'COMPRESSION_UNSUPPORTED' }));

  const badCrc = buildCustomZip([{ name: 'a.txt', data: enc('hello'), crcOverride: 0xdeadbeef }]);
  expect(() => readZipArchive(badCrc)).toThrowError(expect.objectContaining({ code: 'CRC_MISMATCH' }));
});

it('rejects symlinks, zip-slip paths, Windows drives, and case/NFC collisions', () => {
  const symlink = buildCustomZip([{ name: 'link.md', data: enc('/etc/passwd'), extAttr: 0o120777 << 16 }]);
  expect(() => readZipArchive(symlink)).toThrowError(expect.objectContaining({ code: 'LINK_NOT_ALLOWED' }));

  for (const badPath of ['../escape.txt', '/etc/passwd', 'a/../../b.txt', 'C:/evil.txt', 'a\\b.txt', 'bad\u0000name.txt']) {
    const zip = buildCustomZip([{ name: badPath, data: enc('x') }]);
    expect(() => readZipArchive(zip)).toThrowError(expect.objectContaining({ code: 'UNSAFE_PATH' }));
  }

  const caseDup = writeZipArchive([
    { path: 'docs/README.md', bytes: enc('A'), mode: '100644' },
    { path: 'docs/readme.md', bytes: enc('B'), mode: '100644' },
  ]);
  expect(() => readZipArchive(caseDup)).toThrowError(expect.objectContaining({ code: 'NAME_COLLISION' }));

  const nfcDup = writeZipArchive([
    { path: 'docs/cafe\u0301.md', bytes: enc('A'), mode: '100644' },
    { path: 'docs/caf\u00e9.md', bytes: enc('B'), mode: '100644' },
  ]);
  expect(() => readZipArchive(nfcDup)).toThrowError(expect.objectContaining({ code: 'NAME_COLLISION' }));
});

it('blocks zip bombs and enforces archive, file count, per-file, and total unpacked limits', () => {
  const bigZeros = new Uint8Array(2 * 1024 * 1024); // compresses to ~2 KiB!
  const bomb = writeZipArchive([{ path: 'bomb.txt', bytes: bigZeros, mode: '100644' }]);
  expect(bomb.length).toBeLessThan(10_000);
  expect(() => readZipArchive(bomb, { maxFileBytes: 64 * 1024, maxUnpackedBytes: 128 * 1024 }))
    .toThrowError(expect.objectContaining({ code: 'TOO_LARGE' }));

  const twoFiles = writeZipArchive([
    { path: 'a.txt', bytes: new Uint8Array(80), mode: '100644' },
    { path: 'b.txt', bytes: new Uint8Array(80), mode: '100644' },
  ]);
  expect(() => readZipArchive(twoFiles, { maxUnpackedBytes: 100 }))
    .toThrowError(expect.objectContaining({ code: 'TOO_LARGE' }));
  expect(() => readZipArchive(twoFiles, { maxFiles: 1 }))
    .toThrowError(expect.objectContaining({ code: 'TOO_MANY_FILES' }));
  expect(() => readZipArchive(twoFiles, { maxArchiveBytes: 10 }))
    .toThrowError(expect.objectContaining({ code: 'TOO_LARGE' }));
});

it('handles empty archives, directory entries, overlong paths, and malformed central/local headers', () => {
  expect(readZipArchive(writeZipArchive([]))).toEqual([]);

  // Directory entries (nested & root '/') are ignored; overlong or invalid UTF-8 paths are rejected
  const withDirs = buildCustomZip([
    { name: '/', data: new Uint8Array(0) },
    { name: 'dir/', data: new Uint8Array(0) },
    { name: 'dir/file.txt', data: new Uint8Array(0), crcOverride: 0, flags: 0x0808 },
  ]);
  expect(readZipArchive(withDirs).map((e) => e.path)).toEqual(['file.txt']);

  const nonUtf8Zip = Uint8Array.from(writeZipArchive([{ path: 'a.txt', bytes: enc('hi'), mode: '100644' }]));
  const nonUtf8CdOff = new DataView(nonUtf8Zip.buffer).getUint32(nonUtf8Zip.length - 6, true);
  nonUtf8Zip[nonUtf8CdOff + 46] = 0xff;
  expect(() => readZipArchive(nonUtf8Zip)).toThrowError(expect.objectContaining({ code: 'UNSAFE_PATH' }));

  const longPathZip = buildCustomZip([{ name: `${'a'.repeat(300)}.txt`, data: enc('x') }]);
  expect(() => readZipArchive(longPathZip, { maxPathBytes: 64 }))
    .toThrowError(expect.objectContaining({ code: 'UNSAFE_PATH' }));

  // Corrupt EOCD centralOffset/centralSize past eocdOffset
  const good = writeZipArchive([{ path: 'a.txt', bytes: enc('hello'), mode: '100644' }]);
  const badCdBounds = Uint8Array.from(good);
  new DataView(badCdBounds.buffer).setUint32(badCdBounds.length - 10, 99999, true);
  expect(() => readZipArchive(badCdBounds)).toThrowError(expect.objectContaining({ code: 'ARCHIVE_INVALID' }));

  // Bad central directory signature
  const badCdSig = Uint8Array.from(good);
  const cdOff = new DataView(badCdSig.buffer).getUint32(badCdSig.length - 6, true);
  badCdSig[cdOff] = 0x00;
  expect(() => readZipArchive(badCdSig)).toThrowError(expect.objectContaining({ code: 'ARCHIVE_INVALID' }));

  // Truncated central entry extra length
  const badCdExtra = Uint8Array.from(good);
  new DataView(badCdExtra.buffer).setUint16(cdOff + 30, 999, true);
  expect(() => readZipArchive(badCdExtra)).toThrowError(expect.objectContaining({ code: 'ARCHIVE_INVALID' }));

  // Method 0 with mismatched compressedSize !== uncompressedSize
  const badStoreSizes = Uint8Array.from(good);
  new DataView(badStoreSizes.buffer).setUint16(cdOff + 10, 0, true);
  new DataView(badStoreSizes.buffer).setUint32(cdOff + 20, 1, true);
  new DataView(badStoreSizes.buffer).setUint32(cdOff + 24, 5, true);
  expect(() => readZipArchive(badStoreSizes)).toThrowError(expect.objectContaining({ code: 'ARCHIVE_INVALID' }));

  // Bad local header signature
  const badLocalSig = Uint8Array.from(good);
  badLocalSig[0] = 0x00;
  expect(() => readZipArchive(badLocalSig)).toThrowError(expect.objectContaining({ code: 'ARCHIVE_INVALID' }));

  // Local encrypted flag mismatch
  const localEncrypted = Uint8Array.from(good);
  new DataView(localEncrypted.buffer).setUint16(6, 0x0001, true);
  expect(() => readZipArchive(localEncrypted)).toThrowError(expect.objectContaining({ code: 'ENCRYPTED_NOT_ALLOWED' }));

  // Local method mismatch
  const localMethod = Uint8Array.from(good);
  new DataView(localMethod.buffer).setUint16(8, 99, true);
  expect(() => readZipArchive(localMethod)).toThrowError(expect.objectContaining({ code: 'ARCHIVE_INVALID' }));

  // Local CRC mismatch without data descriptor
  const localCrc = Uint8Array.from(good);
  new DataView(localCrc.buffer).setUint32(14, 0x12345678, true);
  expect(() => readZipArchive(localCrc)).toThrowError(expect.objectContaining({ code: 'ARCHIVE_INVALID' }));

  // Local payload extending past centralOffset
  const localDataPastCd = Uint8Array.from(good);
  new DataView(localDataPastCd.buffer).setUint16(28, 999, true);
  expect(() => readZipArchive(localDataPastCd)).toThrowError(expect.objectContaining({ code: 'ARCHIVE_INVALID' }));

  // Stored entry exceeding remainingBudget directly
  const storedZip = buildCustomZip([{ name: 'big.txt', data: enc('0123456789') }]);
  expect(() => readZipArchive(storedZip, { maxUnpackedBytes: 4 }))
    .toThrowError(expect.objectContaining({ code: 'TOO_LARGE' }));

  // Deflated entry with corrupted deflate stream throws ARCHIVE_INVALID
  const defZip = buildCustomZip([{ name: 'bad.txt', data: enc('hello world hello world'), compress: true }]);
  const corruptDef = Uint8Array.from(defZip);
  // Corrupt the compressed data right after local header (30 + 7 = 37)
  corruptDef[37] = 0xff;
  corruptDef[38] = 0xff;
  expect(() => readZipArchive(corruptDef)).toThrowError(expect.objectContaining({ code: 'ARCHIVE_INVALID' }));
});
