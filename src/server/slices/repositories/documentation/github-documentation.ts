import { createHash } from 'node:crypto';
import {
  DOC_CACHE_MAX_ENTRIES,
  DOC_HEADING_MAX_LENGTH,
  DOC_HEADING_SCAN_LINES,
  DOC_MAX_DEADLINE_MS,
  DOC_MAX_DEPTH,
  DOC_MAX_EXCERPT_CHARACTERS,
  DOC_MAX_FILE_BYTES,
  DOC_MAX_FILES,
  DOC_MAX_NETWORK_BYTES,
  DOC_MAX_REQUESTS,
  DOC_MAX_RESPONSE_BYTES,
  DOC_MAX_TOTAL_BYTES,
  DOC_MAX_TREE_ENTRIES,
  GITHUB_DOTCOM_API_ORIGIN,
} from '../constants.js';
import type {
  GitHubDocumentationOptions,
  GitHubDocumentationSource,
  RepositoryDocumentationEntry,
  RepositoryDocumentationIndex,
} from '../types.js';

export type {
  GitHubDocumentationOptions,
  GitHubDocumentationSource,
  RepositoryDocumentationEntry,
  RepositoryDocumentationIndex,
};

type JsonObject = Record<string, unknown>;
type Candidate = {
  path: string;
  sha: string;
  size: number;
  depth: number;
  kind: RepositoryDocumentationEntry['kind'];
};

const shaPattern = /^[a-f0-9]{40}$/;
const githubHostPattern = /^(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/;
const extensions = /\.(?:md|mdx|adoc|rst|txt)$/i;
const decoder = new TextDecoder('utf-8', { fatal: true });
const compare = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);
const limit = (value: number | undefined, maximum: number) =>
  value !== undefined && Number.isSafeInteger(value) && value > 0
    ? Math.min(value, maximum)
    : maximum;
const object = (value: unknown): JsonObject => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Invalid response');
  }
  return value as JsonObject;
};
const sha = (value: unknown): string => {
  if (typeof value !== 'string' || !shaPattern.test(value)) throw new Error('Invalid object id');
  return value;
};

function race<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    const abort = () => reject(new Error('Cancelled'));
    signal.addEventListener('abort', abort, { once: true });
    promise.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort));
  });
}

function heading(path: string, text: string): string | null {
  const lines = text.split('\n', DOC_HEADING_SCAN_LINES);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    const markdown = /^ {0,3}#{1,6}[ \t]+(.+?)\s*#*\s*$/.exec(line)?.[1]?.trim();
    if (markdown) return markdown.slice(0, DOC_HEADING_MAX_LENGTH);
    if (/\.adoc$/i.test(path)) {
      const title = /^=[ \t]+(.+?)\s*$/.exec(line)?.[1]?.trim();
      if (title) return title.slice(0, DOC_HEADING_MAX_LENGTH);
    }
    const underline = lines[i + 1]?.trim() ?? '';
    if (
      line.trim() &&
      ((/\.(?:md|mdx)$/i.test(path) && /^(?:=+|-+)$/.test(underline)) ||
        (/\.rst$/i.test(path) && underline.length >= 3 && !/[\p{L}\p{N}\s]/u.test(underline)))
    ) {
      return line.trim().slice(0, DOC_HEADING_MAX_LENGTH);
    }
  }
  return null;
}

/** Indexed GitHub documentation reader and cache invalidator produced by {@link createGitHubDocumentation}. */
export interface GitHubDocumentationService {
  /** Indexes `docs/`, `adr/`, and `adrs/` entries for `source` with strict byte/request bounds. */
  index(
    source: GitHubDocumentationSource,
    token: string,
    parent?: AbortSignal,
  ): Promise<RepositoryDocumentationIndex>;
  /** Evicts cached documentation entries for `connectionId` (and optionally `repositoryId`). */
  invalidate(connectionId: string, repositoryId?: string): void;
}

/**
 * Creates a bounded GitHub.com and `*.ghe.com` documentation tree/blob indexer.
 * Call with a connection-authorized token; returned excerpts are untrusted repository text.
 */
export function createGitHubDocumentation(
  options: GitHubDocumentationOptions = {},
): GitHubDocumentationService {
  const limits = {
    deadline: limit(options.deadlineMs, DOC_MAX_DEADLINE_MS),
    files: limit(options.maxFiles, DOC_MAX_FILES),
    fileBytes: limit(options.maxFileBytes, DOC_MAX_FILE_BYTES),
    totalBytes: limit(options.maxTotalBytes, DOC_MAX_TOTAL_BYTES),
    depth: limit(options.maxDepth, DOC_MAX_DEPTH),
    treeEntries: limit(options.maxTreeEntries, DOC_MAX_TREE_ENTRIES),
    requests: limit(options.maxRequests, DOC_MAX_REQUESTS),
    responseBytes: limit(options.maxResponseBytes, DOC_MAX_RESPONSE_BYTES),
    networkBytes: limit(options.maxNetworkBytes, DOC_MAX_NETWORK_BYTES),
    excerpt: limit(options.maxExcerptCharacters, DOC_MAX_EXCERPT_CHARACTERS),
  };
  const fetcher = options.fetcher ?? fetch;
  const cache = new Map<
    string,
    { revision: string; entries: readonly RepositoryDocumentationEntry[] }
  >();
  let epoch = 0;

  async function index(
    source: GitHubDocumentationSource,
    token: string,
    parent?: AbortSignal,
  ): Promise<RepositoryDocumentationIndex> {
    const started = Date.now();
    const unavailable = (): RepositoryDocumentationIndex => ({
      entries: [],
      cache: 'unavailable',
      durationMs: Date.now() - started,
    });
    const signal = parent
      ? AbortSignal.any([parent, AbortSignal.timeout(limits.deadline)])
      : AbortSignal.timeout(limits.deadline);
    try {
      signal.throwIfAborted();
      let ref: string | undefined;
      if (source.ref !== undefined) {
        const trimmed = typeof source.ref === 'string' ? source.ref.trim() : '';
        if (
          !trimmed ||
          trimmed.length > 255 ||
          trimmed === '.' ||
          trimmed.includes('..') ||
          trimmed.includes('\\') ||
          /[\u0000-\u001f\u007f]/.test(trimmed)
        ) {
          return unavailable();
        }
        ref = trimmed;
      }
      if (
        !githubHostPattern.test(source.host) ||
        !/^[1-9]\d{0,15}$/.test(source.repositoryId) ||
        !Number.isSafeInteger(Number(source.repositoryId)) ||
        !source.connectionId ||
        source.connectionId.includes('\0') ||
        typeof token !== 'string' ||
        !token
      ) {
        return unavailable();
      }
      const origin =
        source.host === 'github.com' ? GITHUB_DOTCOM_API_ORIGIN : `https://api.${source.host}`;
      const key = `${source.connectionId}\0${source.repositoryId}\0${source.host}\0${ref ?? ''}`;
      const startedEpoch = epoch;
      let requests = 0;
      let networkBytes = 0;
      const get = async (path: string): Promise<JsonObject> => {
        signal.throwIfAborted();
        if (++requests > limits.requests) throw new Error('Request limit');
        const pendingResponse = fetcher(`${origin}/repositories/${source.repositoryId}${path}`, {
          method: 'GET',
          redirect: 'error',
          signal,
          headers: {
            authorization: 'Bearer ' + token,
            accept: 'application/vnd.github+json',
            'x-github-api-version': '2022-11-28',
          },
        });
        let response: Response;
        try {
          response = await race(pendingResponse, signal);
        } catch (error) {
          void pendingResponse.then(
            (late) => late.body?.cancel().catch(() => {}),
            () => {},
          );
          throw error;
        }
        if (!response.ok || !response.body) {
          if (response.body) void response.body.cancel().catch(() => {});
          throw new Error('Request failed');
        }
        const length = response.headers.get('content-length');
        if (
          length &&
          (!/^\d+$/.test(length) ||
            Number(length) > limits.responseBytes ||
            Number(length) > limits.networkBytes - networkBytes)
        ) {
          void response.body.cancel().catch(() => {});
          throw new Error('Response limit');
        }
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        try {
          while (true) {
            const result = await race(reader.read(), signal);
            if (result.done) break;
            size += result.value.byteLength;
            networkBytes += result.value.byteLength;
            if (size > limits.responseBytes || networkBytes > limits.networkBytes) {
              throw new Error('Response limit');
            }
            chunks.push(result.value);
          }
        } finally {
          void reader.cancel().catch(() => {});
        }
        return object(JSON.parse(decoder.decode(Buffer.concat(chunks, size))));
      };
      const repository = await get('');
      if (
        !Number.isSafeInteger(repository['id']) ||
        String(repository['id']) !== source.repositoryId
      ) {
        throw new Error('Invalid repository');
      }
      let targetRef: string;
      if (ref !== undefined) {
        targetRef = ref;
      } else {
        if (
          typeof repository['default_branch'] !== 'string' ||
          !repository['default_branch'] ||
          repository['default_branch'].length > 255 ||
          repository['default_branch'] === '.' ||
          repository['default_branch'] === '..'
        ) {
          throw new Error('Invalid repository');
        }
        targetRef = repository['default_branch'];
      }
      const commit = await get(`/commits/${encodeURIComponent(targetRef)}`);
      const revision = sha(commit['sha']);
      const rootSha = sha(object(object(commit['commit'])['tree'])['sha']);
      const previous = cache.get(key);
      if (previous?.revision === revision) {
        signal.throwIfAborted();
        if (epoch !== startedEpoch) return unavailable();
        return {
          entries: previous.entries.map((entry) => ({ ...entry })),
          cache: 'hit',
          durationMs: Date.now() - started,
        };
      }

      let treeEntries = 0;
      let totalBytes = 0;
      const candidates: Candidate[] = [];
      const pending = [{ sha: rootSha, path: '', depth: 0 }];
      while (pending.length) {
        const current = pending.shift()!;
        const tree = await get(`/git/trees/${current.sha}`);
        if (
          sha(tree['sha']) !== current.sha ||
          tree['truncated'] !== false ||
          !Array.isArray(tree['tree'])
        ) {
          throw new Error('Invalid tree');
        }
        treeEntries += tree['tree'].length;
        if (treeEntries > limits.treeEntries) throw new Error('Tree limit');
        const names = new Set<string>();
        for (const raw of tree['tree']) {
          const item = object(raw);
          const name = item['path'];
          if (
            typeof name !== 'string' ||
            !name ||
            name === '.' ||
            name === '..' ||
            name.includes('/') ||
            name.includes('\\') ||
            /[\u0000-\u001f\u007f]/.test(name) ||
            names.has(name)
          ) {
            throw new Error('Invalid path');
          }
          names.add(name);
          if (name.startsWith('.')) continue;
          if (!current.path && name !== 'docs' && name !== 'adr' && name !== 'adrs') continue;
          const path = current.path ? `${current.path}/${name}` : name;
          if (item['type'] === 'tree' && item['mode'] === '040000') {
            if (current.depth < limits.depth) {
              pending.push({ sha: sha(item['sha']), path, depth: current.depth + 1 });
            }
          } else if (
            current.path &&
            item['type'] === 'blob' &&
            (item['mode'] === '100644' || item['mode'] === '100755') &&
            extensions.test(name)
          ) {
            const size = item['size'];
            if (!Number.isSafeInteger(size) || (size as number) < 0) {
              throw new Error('Invalid size');
            }
            if ((size as number) > limits.fileBytes) continue;
            totalBytes += size as number;
            if (totalBytes > limits.totalBytes || candidates.length >= limits.files) {
              throw new Error('File limit');
            }
            candidates.push({
              path,
              sha: sha(item['sha']),
              size: size as number,
              depth: current.depth,
              kind:
                path.startsWith('adr/') ||
                path.startsWith('adrs/') ||
                path.startsWith('docs/adr/')
                  ? 'adr'
                  : 'docs',
            });
          }
        }
      }
      candidates.sort((a, b) => compare(a.path, b.path));
      const entries: RepositoryDocumentationEntry[] = [];
      for (const candidate of candidates) {
        const blob = await get(`/git/blobs/${candidate.sha}`);
        if (
          sha(blob['sha']) !== candidate.sha ||
          blob['encoding'] !== 'base64' ||
          blob['size'] !== candidate.size ||
          typeof blob['content'] !== 'string'
        ) {
          throw new Error('Invalid blob');
        }
        const encoded = blob['content'].replace(/\n/g, '');
        if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(encoded)) {
          throw new Error('Invalid encoding');
        }
        const bytes = Buffer.from(encoded, 'base64');
        if (
          bytes.length !== candidate.size ||
          createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex') !==
            candidate.sha
        ) {
          throw new Error('Invalid content');
        }
        let text: string;
        try {
          text = decoder.decode(bytes).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
        } catch {
          continue;
        }
        if (!text || /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/.test(text)) continue;
        entries.push({
          path: candidate.path,
          kind: candidate.kind,
          depth: candidate.depth,
          title: heading(candidate.path, text),
          excerpt: text.slice(0, limits.excerpt),
          fingerprint: createHash('sha256').update(bytes).digest('hex'),
        });
      }
      signal.throwIfAborted();
      if (epoch !== startedEpoch) return unavailable();
      cache.delete(key);
      cache.set(key, { revision, entries });
      if (cache.size > DOC_CACHE_MAX_ENTRIES) cache.delete(cache.keys().next().value!);
      return {
        entries: entries.map((entry) => ({ ...entry })),
        cache: 'miss',
        durationMs: Date.now() - started,
      };
    } catch {
      return unavailable();
    }
  }

  return {
    index,
    invalidate(connectionId: string, repositoryId?: string) {
      epoch++;
      const prefix =
        repositoryId !== undefined ? `${connectionId}\0${repositoryId}\0` : `${connectionId}\0`;
      for (const key of cache.keys()) if (key.startsWith(prefix)) cache.delete(key);
    },
  };
}
