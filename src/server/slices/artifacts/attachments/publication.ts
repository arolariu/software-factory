import { marked } from 'marked';
import type { Requester } from '../../../../shared/core/types.js';
import { ATTACHMENT_MAX_COUNT } from '../../../../shared/core/constants.js';
import { walkTokens } from '../../../../shared/core/markdown.js';
import { ATTACHMENT_DIRECTORY } from '../../../../shared/slices/artifacts/attachments.js';
import { ARTIFACT_BRANCH_PREFIX, assertArtifactPath } from '../../../../shared/slices/artifacts/manifest.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { GIT_SHA_40_PATTERN, MAX_PATH_NORMALIZATION_PASSES } from '../constants.js';
import type { ArtifactEffectStore } from '../types.js';
import { mediaUrl } from './service.js';

/** Input parameters validated by {@link validateIssueAttachments} before publishing a work-item body. */
type AttachmentPublicationInput = {
  store: Pick<ArtifactEffectStore, 'get' | 'isAttachmentBatchPublishable'>;
  requester: Requester;
  connectionId: string;
  repositoryId?: string;
  target: { host: string; scope: string; name: string };
  body: string | undefined;
  batchId: string | undefined;
  receiptIds: string[] | undefined;
};

const invalid = (): never => { throw new ApiFailure('INVALID_REQUEST'); };
const githubHostPattern = /^(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/;
const rawGithubHostPattern = /^raw\.(?:githubusercontent\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)$/;
const factoryUuidRawPattern = new RegExp(
  `^/[^/\\s]+/[^/\\s]+/raw/[0-9a-f]{40,64}/${ATTACHMENT_DIRECTORY}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.[a-z0-9]+$`,
);
const factoryUuidBlobPattern = new RegExp(
  `^/[^/\\s]+/[^/\\s]+/blob/[0-9a-f]{40,64}/${ATTACHMENT_DIRECTORY}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.[a-z0-9]+$`,
);
const factoryUuidRawHostPattern = new RegExp(
  `^/[^/\\s]+/[^/\\s]+/[^/\\s]+/${ATTACHMENT_DIRECTORY}/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\\.[a-z0-9]+$`,
);
const artifactBranchAttachmentPattern = new RegExp(`/${ARTIFACT_BRANCH_PREFIX}[^/\\s]+/${ATTACHMENT_DIRECTORY}/`);
const schemePattern = /^[a-z][a-z0-9+.-]*:/i;
const httpOrProtocolRelativePattern = /^(?:https?:|\/\/)/i;
const relativeAttachmentPattern = new RegExp(`(?:^|/)${ATTACHMENT_DIRECTORY}/`);
const markdownEscapePattern = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const urlAttributes = new Set(['src', 'href', 'srcset']);
const htmlNamedEntities: Record<string, string> = Object.assign(Object.create(null) as Record<string, string>, {
  amp: '&',
  sol: '/',
  bsol: '\\',
  colon: ':',
  quest: '?',
  equals: '=',
  num: '#',
  period: '.',
});

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function decodeHtmlEntities(text: string): string {
  return text.replace(
    /&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi,
    (match, dec?: string, hex?: string, named?: string) => {
      if (dec !== undefined || hex !== undefined) {
        const codePoint = parseInt((dec ?? hex)!, dec !== undefined ? 10 : 16);
        return codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : match;
      }
      return htmlNamedEntities[named!.toLowerCase()] ?? match;
    },
  );
}

function decodePercentEscapes(text: string): string {
  let decoded = text;
  for (let i = 0; i < 3; i++) {
    const next = decoded.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (next === decoded) break;
    decoded = next;
  }
  return decoded;
}

function normalizePathSegments(rawPath: string): string {
  let decoded = decodePercentEscapes(rawPath).replace(/\\/g, '/').replace(/\/+/g, '/');
  for (let i = 0; ; i++) {
    const next = decoded.replace(/\/\.\//g, '/').replace(/\/[^/\s]+\/\.\.\//g, '/');
    if (next === decoded) break;
    if (i === MAX_PATH_NORMALIZATION_PASSES) invalid();
    decoded = next;
  }
  return decoded.toLowerCase();
}

function hasRawQueryParam(rawQuery: string): boolean {
  return rawQuery.length > 0 && rawQuery
    .split(/[&;]/)
    .some((param) => decodePercentEscapes(param.split('=', 1)[0]!).toLowerCase() === 'raw');
}

function normalizeDestination(text: string): {
  kind: 'http' | 'other_scheme' | 'relative';
  hostname: string;
  path: string;
  hasRawQuery: boolean;
} {
  const unescaped = text.trim().replace(markdownEscapePattern, '$1');
  if (httpOrProtocolRelativePattern.test(unescaped)) {
    const candidate = unescaped.startsWith('//') ? `https:${unescaped}` : unescaped;
    let parsed: URL | null = null;
    try {
      parsed = new URL(candidate);
    } catch {
      // Fall through to best-effort path normalization below.
    }
    if (parsed && (parsed.protocol === 'http:' || parsed.protocol === 'https:')) {
      const rawQuery = parsed.search.startsWith('?') ? parsed.search.slice(1) : '';
      return {
        kind: 'http',
        hostname: decodePercentEscapes(parsed.hostname).toLowerCase(),
        path: normalizePathSegments(parsed.pathname),
        hasRawQuery: hasRawQueryParam(rawQuery),
      };
    }
  }
  const withoutFragment = unescaped.split('#', 1)[0]!;
  const queryStart = withoutFragment.indexOf('?');
  const rawPath = queryStart >= 0 ? withoutFragment.slice(0, queryStart) : withoutFragment;
  const rawQuery = queryStart >= 0 ? withoutFragment.slice(queryStart + 1) : '';
  return {
    kind: schemePattern.test(unescaped) ? 'other_scheme' : 'relative',
    hostname: '',
    path: normalizePathSegments(rawPath),
    hasRawQuery: hasRawQueryParam(rawQuery),
  };
}

const createReservedMatcher = (target: { host: string; scope: string; name: string }) => {
  const targetHost = target.host.toLowerCase();
  const repoPrefix = `/${escapeRegex(target.scope.toLowerCase())}/${escapeRegex(target.name.toLowerCase())}/`;
  const targetRepoRawPattern = new RegExp(`^${repoPrefix}raw/[^/\\s]+/${ATTACHMENT_DIRECTORY}/`);
  const targetRepoBlobPattern = new RegExp(`^${repoPrefix}blob/[^/\\s]+/${ATTACHMENT_DIRECTORY}/`);
  const rawHostTargetRepoPattern = new RegExp(`^${repoPrefix}[^/\\s]+/${ATTACHMENT_DIRECTORY}/`);

  return (text: string): boolean => {
    const normalized = normalizeDestination(text);
    if (artifactBranchAttachmentPattern.test(normalized.path)) return true;
    if (normalized.kind === 'relative') return relativeAttachmentPattern.test(normalized.path);
    if (normalized.kind !== 'http') return false;

    const { hostname, path, hasRawQuery } = normalized;
    const isGitHubHost = hostname === targetHost || githubHostPattern.test(hostname);
    if (isGitHubHost) {
      if (targetRepoRawPattern.test(path) || factoryUuidRawPattern.test(path)) return true;
      if (hasRawQuery && (targetRepoBlobPattern.test(path) || factoryUuidBlobPattern.test(path))) return true;
    }
    if (rawGithubHostPattern.test(hostname)) {
      if (rawHostTargetRepoPattern.test(path) || factoryUuidRawHostPattern.test(path)) return true;
    }
    return false;
  };
};

function parseHtmlTagAttributes(tagBody: string): Array<{ name: string; value: string }> {
  const attributes: Array<{ name: string; value: string }> = [];
  let cursor = 0;
  while (cursor < tagBody.length && !/[\s/>]/.test(tagBody[cursor]!)) cursor += 1;
  while (cursor < tagBody.length) {
    while (cursor < tagBody.length && /[\s/]/.test(tagBody[cursor]!)) cursor += 1;
    if (cursor >= tagBody.length) break;
    const nameStart = cursor;
    while (cursor < tagBody.length && !/[\s=/>]/.test(tagBody[cursor]!)) cursor += 1;
    const name = tagBody.slice(nameStart, cursor).toLowerCase();
    while (cursor < tagBody.length && /\s/.test(tagBody[cursor]!)) cursor += 1;
    if (tagBody[cursor] !== '=') continue;
    cursor += 1;
    while (cursor < tagBody.length && /\s/.test(tagBody[cursor]!)) cursor += 1;
    let value = '';
    const quote = tagBody[cursor];
    if (quote === '"' || quote === "'") {
      cursor += 1;
      const valueStart = cursor;
      while (cursor < tagBody.length && tagBody[cursor] !== quote) cursor += 1;
      value = tagBody.slice(valueStart, cursor);
      if (cursor < tagBody.length) cursor += 1;
    } else {
      const valueStart = cursor;
      while (cursor < tagBody.length && !/[\s>]/.test(tagBody[cursor]!)) cursor += 1;
      value = tagBody.slice(valueStart, cursor);
    }
    if (name) attributes.push({ name, value });
  }
  return attributes;
}

function validateBodyUrls(body: string, urls: Set<string>, target: { host: string; scope: string; name: string }): void {
  const reservedDestination = createReservedMatcher(target);
  const containsReservedUrl = (text: string): boolean => {
    const candidates = text.match(/(?:https?:\/\/+|\/\/)[^\s<>"'`]+/gi) ?? [];
    return candidates.some(reservedDestination);
  };

  const validateHtml = (text: string): void => {
    for (let cursor = 0; cursor < text.length;) {
      const start = text.indexOf('<', cursor);
      if (start < 0) return;
      let quote = '';
      let end = start + 1;
      for (; end < text.length; end++) {
        const character = text[end];
        if (quote) {
          if (character === quote) quote = '';
        } else if (character === '"' || character === "'") {
          quote = character;
        } else if (character === '>') {
          break;
        }
      }
      if (end === text.length) {
        const unclosed = text.slice(start);
        if (unclosed.split(/[\s"'<>`,]+/).some((part) =>
          reservedDestination(decodeHtmlEntities(part.replace(/^[a-z][a-z0-9_-]*=/i, ''))))) {
          invalid();
        }
        return;
      }
      const tagBody = text.slice(start + 1, end);
      for (const attr of parseHtmlTagAttributes(tagBody)) {
        if (!urlAttributes.has(attr.name)) continue;
        if (attr.name === 'srcset') {
          for (const candidate of attr.value.split(',')) {
            const urlPart = candidate.trim().split(/\s+/, 1)[0] ?? '';
            if (urlPart && reservedDestination(decodeHtmlEntities(urlPart))) invalid();
          }
        } else if (reservedDestination(decodeHtmlEntities(attr.value))) {
          invalid();
        }
      }
      cursor = end + 1;
    }
  };

  const tokens = marked.lexer(body);
  const imageDescriptions = new WeakSet<object>();
  walkTokens(tokens, (token) => {
    if (token.type === 'image' && !imageDescriptions.has(token)) {
      walkTokens(token.tokens ?? [], (child) => { imageDescriptions.add(child); });
    }
  });

  const found = new Set<string>();
  walkTokens(tokens, (token) => {
    if (token.type === 'image' || token.type === 'link' || token.type === 'def') {
      if (!reservedDestination(token.href)) return;
      if (token.type !== 'image' || imageDescriptions.has(token) || !urls.has(token.href)) invalid();
      const suffix = `](${token.href})`;
      if (!token.raw.startsWith('![') || !token.raw.endsWith(suffix) || found.has(token.href)) invalid();
      found.add(token.href);
    } else if (token.type === 'html') {
      validateHtml(token.raw);
    } else if (token.type === 'text' && !token.tokens?.length) {
      if (containsReservedUrl(token.raw)) invalid();
    }
  });
  if (found.size !== urls.size) invalid();
}

/**
 * Verifies that every Factory attachment URL inside `input.body` corresponds 1-to-1 with a confirmed
 * receipt in the active `input.batchId`, rejecting spoofed, unconfirmed, duplicate, or HTML-embedded links.
 */
export function validateIssueAttachments(input: AttachmentPublicationInput): void {
  const { store, requester, connectionId, target, body = '', batchId, receiptIds } = input;
  if ((batchId === undefined) !== (receiptIds === undefined)) invalid();
  const ids = receiptIds ?? [];
  if (ids.length > ATTACHMENT_MAX_COUNT || new Set(ids).size !== ids.length) invalid();
  if (batchId !== undefined && !store.isAttachmentBatchPublishable(requester.id, connectionId, batchId)) {
    invalid();
  }

  const urls = new Set<string>();
  for (const id of ids) {
    const receipt = store.get(id);
    if (!receipt) throw new ApiFailure('INVALID_REQUEST');
    if (
      receipt.userId !== requester.id ||
      receipt.connectionId !== connectionId ||
      receipt.scopeId !== batchId ||
      receipt.namespace !== 'attachments' ||
      receipt.operation !== 'put_artifact' ||
      receipt.state !== 'confirmed' ||
      receipt.host !== target.host ||
      !receipt.commitSha ||
      !GIT_SHA_40_PATTERN.test(receipt.commitSha) ||
      !receipt.repositoryPath.startsWith(`${ATTACHMENT_DIRECTORY}/`)
    ) {
      invalid();
    }
    try {
      assertArtifactPath('attachments', receipt.repositoryPath);
    } catch {
      invalid();
    }
    if (receipt.host === 'local' && !input.repositoryId) invalid();
    const url = mediaUrl(receipt, { repositoryId: input.repositoryId ?? '', target: { ...target, project: null } });
    if (urls.has(url)) invalid();
    urls.add(url);
  }

  validateBodyUrls(body, urls, target);
}
