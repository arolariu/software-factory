import { createHash } from 'node:crypto';
import { constants, type BigIntStats } from 'node:fs';
import { lstat, open, readdir, realpath } from 'node:fs/promises';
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

export interface RepositoryDocumentationCacheOptions {
  maxFiles?: number;
  maxFileBytes?: number;
  maxTotalBytes?: number;
  maxDepth?: number;
  maxExcerptCharacters?: number;
  readConcurrency?: number;
  deadlineMs?: number;
}

interface Limits {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
  maxDepth: number;
  maxExcerptCharacters: number;
  readConcurrency: number;
  deadlineMs: number;
}

interface Candidate {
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

const supportedExtensions = /\.(?:adoc|md|mdx|rst|txt)$/i;
const hidden = (name: string) => name.startsWith('.');
const metadata = (file: Candidate) =>
  `${file.path}\0${file.kind}\0${file.size}\0${file.mtimeNs}\0${file.ctimeNs}\0${file.device}\0${file.inode}`;
const cacheKey = (source: RepositoryDocumentationSource) => `${source.connectionId}\0${source.repositoryId}`;
const textDecoder = new TextDecoder('utf-8', { fatal: true });
const noFollow = constants.O_NOFOLLOW ?? 0;

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function normalizeText(value: string): string {
  return value.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
}

function titleOf(text: string): string | null {
  for (const line of text.split('\n', 40)) {
    const heading = /^ {0,3}#{1,6}[ \t]+(.+?)\s*#*\s*$/.exec(line)?.[1]?.trim();
    if (heading) return heading.slice(0, 500);
  }
  return null;
}

function within(parent: string, child: string): boolean {
  const path = relative(parent, child);
  return path === '' || (!path.startsWith(`..${sep}`) && path !== '..' && !isAbsolute(path));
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
  await Promise.all(Array.from({ length: Math.min(limit, values.length) }, worker));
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
    deadlineMs: positive(options.deadlineMs, 1_500),
  };
  const cache = new Map<string, CachedIndex>();
  const now = Date.now;

  async function discover(
    root: string,
    relativeRoot: string,
    kind: RepositoryDocumentationEntry['kind'],
    skipDocsAdr: boolean,
    signal: AbortSignal,
  ): Promise<Candidate[]> {
    const start = resolve(root, relativeRoot);
    const results: Candidate[] = [];
    const pending = [{ absolute: start, path: relativeRoot, depth: 0 }];
    while (pending.length > 0) {
      signal.throwIfAborted();
      const current = pending.shift()!;
      let directory: BigIntStats;
      try {
        directory = await lstat(current.absolute, { bigint: true });
      } catch {
        continue;
      }
      if (directory.isSymbolicLink() || !directory.isDirectory() || !within(root, current.absolute)) continue;
      let names: string[];
      try {
        names = (await readdir(current.absolute)).sort((a, b) => a.localeCompare(b));
      } catch {
        return [];
      }
      for (const name of names) {
        signal.throwIfAborted();
        if (hidden(name) || (skipDocsAdr && current.path === 'docs' && name.toLowerCase() === 'adr')) continue;
        const absolute = resolve(current.absolute, name);
        const path = `${current.path}/${name}`;
        if (!within(root, absolute)) continue;
        let stats: BigIntStats;
        try {
          stats = await lstat(absolute, { bigint: true });
        } catch {
          continue;
        }
        if (stats.isSymbolicLink()) continue;
        if (stats.isDirectory()) {
          if (current.depth < limits.maxDepth) pending.push({ absolute, path, depth: current.depth + 1 });
          continue;
        }
        if (!stats.isFile() || !supportedExtensions.test(name)) continue;
        const details = statMetadata(stats);
        if (details.size > limits.maxFileBytes) continue;
        results.push({
          path, absolutePath: absolute, kind, depth: current.depth + 1, ...details,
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
    const candidates = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
    if (candidates.length > limits.maxFiles) return null;
    let totalBytes = 0;
    for (const candidate of candidates) {
      totalBytes += candidate.size;
      if (totalBytes > limits.maxTotalBytes) return null;
    }
    return candidates;
  }

  async function readCandidate(candidate: Candidate, signal: AbortSignal):
  Promise<RepositoryDocumentationEntry | null> {
    signal.throwIfAborted();
    let handle;
    try {
      handle = await open(candidate.absolutePath, constants.O_RDONLY | noFollow);
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile() || Number(stats.size) > limits.maxFileBytes ||
        stats.dev.toString() !== candidate.device || stats.ino.toString() !== candidate.inode) return null;
      const bytes = Buffer.alloc(limits.maxFileBytes + 1);
      const { bytesRead } = await handle.read(bytes, 0, bytes.length, 0);
      signal.throwIfAborted();
      if (bytesRead > limits.maxFileBytes) return null;
      const raw = bytes.subarray(0, bytesRead);
      if (raw.includes(0)) return null;
      let text: string;
      try {
        text = normalizeText(textDecoder.decode(raw));
      } catch {
        return null;
      }
      if (!text) return null;
      return {
        path: candidate.path,
        kind: candidate.kind,
        title: titleOf(text),
        excerpt: text.slice(0, limits.maxExcerptCharacters),
        fingerprint: createHash('sha256').update(raw).digest('hex'),
        depth: candidate.depth,
      };
    } catch {
      signal.throwIfAborted();
      return null;
    } finally {
      await handle?.close().catch(() => {});
    }
  }

  async function index(source: RepositoryDocumentationSource, parent?: AbortSignal):
  Promise<RepositoryDocumentationIndex> {
    const started = now();
    const deadline = AbortSignal.timeout(limits.deadlineMs);
    const signal = parent ? AbortSignal.any([parent, deadline]) : deadline;
    try {
      signal.throwIfAborted();
      let rootStats: BigIntStats;
      try {
        rootStats = await lstat(source.workingCopyPath, { bigint: true });
      } catch {
        return unavailable(started, now);
      }
      if (rootStats.isSymbolicLink() || !rootStats.isDirectory()) return unavailable(started, now);
      const root = await realpath(source.workingCopyPath);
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
      const entries = await mapBounded(candidates, limits.readConcurrency, signal, (candidate) =>
        readCandidate(candidate, signal));
      signal.throwIfAborted();
      entries.sort((a, b) => a.path.localeCompare(b.path));
      cache.set(key, { root, revision: source.revision, candidates: signatures, entries });
      return { entries, cache: 'miss', durationMs: Math.max(0, now() - started) };
    } catch {
      return unavailable(started, now);
    }
  }

  return {
    index,
    invalidate(connectionId: string, repositoryId?: string) {
      if (repositoryId !== undefined) cache.delete(`${connectionId}\0${repositoryId}`);
      else {
        const prefix = `${connectionId}\0`;
        for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
      }
    },
  };
}
