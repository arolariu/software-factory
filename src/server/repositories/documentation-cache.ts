import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, opendir, realpath } from 'node:fs/promises';
import { isAbsolute, relative, resolve, sep } from 'node:path';

export interface RepositoryDocumentationSource {
  connectionId: string;
  repositoryId: string;
  revision: string | null;
  workingCopyPath: string;
}

export interface RepositoryDocumentationEntry {
  path: string;
  kind: 'docs' | 'adr';
  title: string | null;
  excerpt: string;
  fingerprint: string;
  depth: number;
}

export interface RepositoryDocumentationIndex {
  entries: readonly RepositoryDocumentationEntry[];
  cache: 'hit' | 'miss' | 'unavailable';
  durationMs: number;
}

interface DocumentationFileHandle {
  stat(options: { bigint: true }): Promise<BigIntStats>;
  read(buffer: Buffer, offset: number, length: number, position: number):
  Promise<{ bytesRead: number; buffer: Buffer }>;
  close(): Promise<void>;
}

export interface RepositoryDocumentationCacheOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxDepth?: number;
  maxExcerptCharacters?: number;
  readConcurrency?: number;
  maxDirectoryEntries?: number;
  deadlineMs?: number;
  openFile?: (path: string, signal: AbortSignal) => Promise<DocumentationFileHandle>;
}

interface Limits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxDepth: number;
  maxExcerptCharacters: number;
  readConcurrency: number;
  maxDirectoryEntries: number;
  deadlineMs: number;
}

interface Candidate {
  root: string;
  path: string;
  absolutePath: string;
  kind: RepositoryDocumentationEntry['kind'];
  depth: number;
  size: number;
  mtimeNs: string;
  ctimeNs: string;
  device: string;
  inode: string;
}

interface CachedIndex {
  revision: string | null;
  root: string;
  candidates: readonly string[];
  entries: readonly RepositoryDocumentationEntry[];
}

interface CacheGeneration {
  connections: Map<string, number>;
  repositories: Map<string, number>;
}

const supportedExtensions = /\.(?:adoc|md|mdx|rst|txt)$/i;
const hidden = (name: string) => name.startsWith('.');
const metadata = (file: Candidate) =>
  `${file.path}\0${file.kind}\0${file.size}\0${file.mtimeNs}\0${file.ctimeNs}\0${file.device}\0${file.inode}`;
const cacheKey = (source: RepositoryDocumentationSource) => `${source.connectionId}\0${source.repositoryId}`;
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const noFollow = constants.O_NOFOLLOW ?? 0;
const compareText = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function normalizeText(value: string): string {
  return value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
}

function titleOf(path: string, text: string): string | null {
  const lines = text.split('\n', 40);
  const isMarkdown = /\.(?:md|mdx)$/i.test(path);
  const isAsciiDoc = /\.adoc$/i.test(path);
  const isRst = /\.rst$/i.test(path);
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index]!;
    const heading = /^ {0,3}#{1,6}[ \t]+(.+?)\s*#*\s*$/.exec(line)?.[1]?.trim();
    if (heading) return heading.slice(0, 500);
    if (isAsciiDoc) {
      const asciidoc = /^=[ \t]+(.+?)\s*$/.exec(line)?.[1]?.trim();
      if (asciidoc) return asciidoc.slice(0, 500);
    }
    const underline = lines[index + 1]?.trim() ?? '';
    const setext = isMarkdown && /^(?:=+|-+)[ \t]*$/.test(underline);
    const rst = isRst && underline.length >= 3 && !/[\p{L}\p{N}\s]/u.test(underline);
    if (index + 1 < lines.length && (setext || rst)) {
      const setext = line.trim();
      if (setext) return setext.slice(0, 500);
    }
  }
  return null;
}

function within(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ENOENT' || code === 'ENOTDIR';
}

function raceWithSignal<T>(pending: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const aborted = () => {
      try {
        signal.throwIfAborted();
      } catch (error) {
        reject(error);
      }
    };
    signal.addEventListener('abort', aborted, { once: true });
    pending.then(resolve, reject).finally(() => signal.removeEventListener('abort', aborted));
  });
}

async function boundedOpen(path: string, signal: AbortSignal) {
  const pending = open(path, constants.O_RDONLY | noFollow);
  try {
    return await raceWithSignal(pending, signal);
  } catch (error) {
    void pending.then((handle) => handle.close().catch(() => {}), () => {});
    throw error;
  }
}

async function boundedOpenDirectory(path: string, signal: AbortSignal) {
  const pending = opendir(path);
  try {
    return await raceWithSignal(pending, signal);
  } catch (error) {
    void pending.then((directory) => directory.close().catch(() => {}), () => {});
    throw error;
  }
}

async function boundedClose(handle: DocumentationFileHandle, signal: AbortSignal) {
  const closing = handle.close().catch(() => {});
  if (signal.aborted) {
    void closing;
    return;
  }
  await raceWithSignal(closing, signal).catch(() => {});
}

async function readDirectoryNames(path: string, remaining: number, signal: AbortSignal): Promise<string[]> {
  const directory = await boundedOpenDirectory(path, signal);
  const names: string[] = [];
  try {
    while (true) {
      const entry = await raceWithSignal(directory.read(), signal);
      if (entry === null) break;
      names.push(entry.name);
      if (names.length > remaining) throw new Error('Documentation directory entry limit exceeded.');
    }
    return names.sort(compareText);
  } finally {
    const closing = directory.close();
    try {
      await raceWithSignal(closing, signal);
    } catch {
      void closing.catch(() => {});
    }
  }
}

function statMetadata(stats: BigIntStats) {
  return {
    size: Number(stats.size),
    mtimeNs: stats.mtimeNs.toString(),
    ctimeNs: stats.ctimeNs.toString(),
    device: stats.dev.toString(),
    inode: stats.ino.toString(),
  };
}

function unavailable(started: number, now: () => number): RepositoryDocumentationIndex {
  return { entries: [], cache: 'unavailable', durationMs: Math.max(0, now() - started) };
}

async function mapBounded<T, U>(
  values: readonly T[],
  limit: number,
  signal: AbortSignal,
  map: (value: T) => Promise<U | null>,
): Promise<U[]> {
  const results: U[] = [];
  let next = 0;
  const worker = async () => {
    while (true) {
      signal.throwIfAborted();
      const index = next++;
      if (index >= values.length) return;
      const value = await map(values[index]!);
      if (value !== null) results.push(value);
    }
  };
  const workers = await Promise.allSettled(Array.from({ length: Math.min(limit, values.length) }, worker));
  const rejected = workers.find((result) => result.status === 'rejected');
  if (rejected?.status === 'rejected') throw rejected.reason;
  return results;
}

export function createRepositoryDocumentationCache(options: RepositoryDocumentationCacheOptions = {}) {
  const limits: Limits = {
    maxFiles: positive(options.maxFiles, 250),
    maxFileBytes: positive(options.maxFileBytes, 256 * 1024),
    maxTotalBytes: positive(options.maxTotalBytes, 2 * 1024 * 1024),
    maxDepth: positive(options.maxDepth, 8),
    maxExcerptCharacters: positive(options.maxExcerptCharacters, 8_000),
    readConcurrency: positive(options.readConcurrency, 4),
    maxDirectoryEntries: positive(options.maxDirectoryEntries, positive(options.maxFiles, 250) * 8),
    deadlineMs: positive(options.deadlineMs, 1_500),
  };
  const cache = new Map<string, CachedIndex>();
  const generations: CacheGeneration = { connections: new Map(), repositories: new Map() };
  const now = Date.now;
  const generation = (source: RepositoryDocumentationSource) =>
    (generations.connections.get(source.connectionId) ?? 0) + (generations.repositories.get(cacheKey(source)) ?? 0);
  const openFile = options.openFile ?? boundedOpen;

  async function discover(
    root: string,
    relativeRoot: string,
    kind: RepositoryDocumentationEntry['kind'],
    skipDocsAdr: boolean,
    signal: AbortSignal,
  ): Promise<Candidate[]> {
    const start = resolve(root, relativeRoot);
    const results: Candidate[] = [];
    let entryBudget = limits.maxDirectoryEntries;
    if (relativeRoot === 'docs/adr') {
      try {
        const parent = await raceWithSignal(lstat(resolve(root, 'docs'), { bigint: true }), signal);
        if (parent.isSymbolicLink() || !parent.isDirectory()) return results;
      } catch (error) {
        if (missing(error)) return results;
        throw error;
      }
    }
    const pending = [{ absolute: start, path: relativeRoot, depth: 0 }];
    while (pending.length > 0) {
      signal.throwIfAborted();
      const current = pending.shift()!;
      let directory: BigIntStats;
      try {
        directory = await raceWithSignal(lstat(current.absolute, { bigint: true }), signal);
      } catch (error) {
        if (missing(error)) continue;
        throw error;
      }
      if (directory.isSymbolicLink() || !directory.isDirectory() || !within(root, current.absolute)) continue;
      const resolvedDirectory = await raceWithSignal(realpath(current.absolute), signal);
      if (!within(root, resolvedDirectory)) continue;
      const names = await readDirectoryNames(resolvedDirectory, entryBudget, signal);
      entryBudget -= names.length;
      for (const name of names) {
        signal.throwIfAborted();
        if (hidden(name) || (skipDocsAdr && current.path === 'docs' && name.toLowerCase() === 'adr')) continue;
        const absolute = resolve(current.absolute, name);
        const path = `${current.path}/${name}`;
        if (!within(root, absolute)) continue;
        let stats: BigIntStats;
        try {
          stats = await raceWithSignal(lstat(absolute, { bigint: true }), signal);
        } catch (error) {
          if (missing(error)) continue;
          throw error;
        }
        if (stats.isSymbolicLink()) continue;
        if (stats.isDirectory()) {
          if (current.depth < limits.maxDepth) pending.push({ absolute, path, depth: current.depth + 1 });
          continue;
        }
        if (!stats.isFile() || !supportedExtensions.test(name)) continue;
        const details = statMetadata(stats);
        if (details.size > limits.maxFileBytes) continue;
        const resolvedFile = await raceWithSignal(realpath(absolute), signal);
        if (!within(root, resolvedFile)) continue;
        results.push({
          root, path, absolutePath: resolvedFile, kind, depth: current.depth + 1, ...details,
        });
        if (results.length > limits.maxFiles) throw new Error('Documentation file limit exceeded.');
      }
    }
    return results;
  }

  async function listCandidates(root: string, signal: AbortSignal): Promise<Candidate[] | null> {
    const groups = await Promise.all([
      discover(root, 'docs', 'docs', true, signal),
      discover(root, 'adrs', 'adr', false, signal),
      discover(root, 'docs/adr', 'adr', false, signal),
    ]).catch(() => null);
    if (!groups) return null;
    const byPath = new Map<string, Candidate>();
    for (const candidate of groups.flat()) byPath.set(candidate.path, candidate);
    const candidates = [...byPath.values()].sort((a, b) => compareText(a.path, b.path));
    if (candidates.length > limits.maxFiles) return null;
    let totalBytes = 0;
    for (const candidate of candidates) {
      totalBytes += candidate.size;
      if (totalBytes > limits.maxTotalBytes) return null;
    }
    return candidates;
  }

  async function readCandidate(candidate: Candidate, signal: AbortSignal):
  Promise<{ entry: RepositoryDocumentationEntry; signature: string } | null> {
    signal.throwIfAborted();
    let handle: DocumentationFileHandle | undefined;
    try {
      handle = await openFile(candidate.absolutePath, signal);
      const openedPath = await raceWithSignal(realpath(candidate.absolutePath), signal);
      if (!within(candidate.root, openedPath)) return null;
      const stats = await raceWithSignal(handle.stat({ bigint: true }), signal);
      if (!stats.isFile() || Number(stats.size) > limits.maxFileBytes ||
        stats.dev.toString() !== candidate.device || stats.ino.toString() !== candidate.inode) return null;
      const bytes = Buffer.alloc(limits.maxFileBytes + 1);
      let offset = 0;
      while (offset < bytes.length) {
        const { bytesRead } = await raceWithSignal(handle.read(bytes, offset, bytes.length - offset, offset), signal);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset > limits.maxFileBytes) return null;
      const raw = bytes.subarray(0, offset);
      if (raw.includes(0)) return null;
      let text: string;
      try {
        text = normalizeText(textDecoder.decode(raw));
      } catch {
        return null;
      }
      if (!text || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) return null;
      return {
        signature: metadata({ ...candidate, ...statMetadata(stats) }),
        entry: {
          path: candidate.path,
          kind: candidate.kind,
          title: titleOf(candidate.path, text),
          excerpt: text.slice(0, limits.maxExcerptCharacters),
          fingerprint: createHash('sha256').update(raw).digest('hex'),
          depth: candidate.depth,
        },
      };
    } catch (error) {
      signal.throwIfAborted();
      if (missing(error) || (error as NodeJS.ErrnoException | undefined)?.code === 'ELOOP') return null;
      throw error;
    } finally {
      if (handle) await boundedClose(handle, signal);
    }
  }

  async function index(source: RepositoryDocumentationSource, parent?: AbortSignal):
  Promise<RepositoryDocumentationIndex> {
    const started = now();
    const activeGeneration = generation(source);
    const deadline = AbortSignal.timeout(limits.deadlineMs);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    try {
      signal.throwIfAborted();
      let rootStats: BigIntStats;
      try {
        rootStats = await raceWithSignal(lstat(source.workingCopyPath, { bigint: true }), signal);
      } catch (error) {
        if (!missing(error)) signal.throwIfAborted();
        return unavailable(started, now);
      }
      if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return unavailable(started, now);
      const root = await raceWithSignal(realpath(source.workingCopyPath), signal);
      const resolvedRootStats = await raceWithSignal(lstat(root, { bigint: true }), signal);
      if (resolvedRootStats.isSymbolicLink() || !resolvedRootStats.isDirectory() ||
        resolvedRootStats.dev !== rootStats.dev || resolvedRootStats.ino !== rootStats.ino) {
        return unavailable(started, now);
      }
      const candidates = await listCandidates(root, signal);
      if (candidates === null) return unavailable(started, now);
      const key = cacheKey(source);
      const signatures = candidates.map(metadata);
      const previous = cache.get(key);
      if (previous && previous.root === root && previous.revision === source.revision &&
        previous.candidates.length === signatures.length &&
        previous.candidates.every((value, index) => value === signatures[index])) {
        return { entries: previous.entries, cache: 'hit', durationMs: Math.max(0, now() - started) };
      }
      const loaded = await mapBounded(candidates, limits.readConcurrency, signal, (candidate) =>
        readCandidate(candidate, signal));
      signal.throwIfAborted();
      if (generation(source) !== activeGeneration) return unavailable(started, now);
      const updatedSignatures = new Map(loaded.map(({ entry, signature }) => [entry.path, signature]));
      const cachedSignatures = candidates.map((candidate, index) => updatedSignatures.get(candidate.path) ?? signatures[index]!);
      const entries = loaded.map(({ entry }) => entry).sort((a, b) => compareText(a.path, b.path));
      cache.set(key, { root, revision: source.revision, candidates: cachedSignatures, entries });
      return { entries, cache: 'miss', durationMs: Math.max(0, now() - started) };
    } catch {
      return unavailable(started, now);
    }
  }

  return {
    index,
    invalidate(connectionId: string, repositoryId?: string) {
      if (repositoryId !== undefined) {
        const key = `${connectionId}\0${repositoryId}`;
        generations.repositories.set(key, (generations.repositories.get(key) ?? 0) + 1);
        cache.delete(key);
      }
      else {
        generations.connections.set(connectionId, (generations.connections.get(connectionId) ?? 0) + 1);
        const prefix = `${connectionId}\0`;
        for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
      }
    },
  };
}
