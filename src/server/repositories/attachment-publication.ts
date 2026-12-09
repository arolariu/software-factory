import { marked } from 'marked';
import { ARTIFACT_BRANCH_PREFIX, assertArtifactPath } from '../../shared/artifacts.js';
import {
  ATTACHMENT_DIRECTORY,
  ATTACHMENT_MAX_COUNT,
} from '../../shared/attachments.js';
import { ApiFailure } from '../http/problems.js';
import type { Requester } from '../http/portal-modules.js';
import type { ArtifactEffectStore } from './artifact-effects.js';

type Publication = {
  store: Pick<ArtifactEffectStore, 'get' | 'isAttachmentBatchPublishable'>;
  requester: Requester;
  connectionId: string;
  target: { host: string; scope: string; name: string };
  body: string | undefined;
  batchId: string | undefined;
  receiptIds: string[] | undefined;
};

const invalid = (): never => { throw new ApiFailure('INVALID_REQUEST'); };
const rawAttachmentPattern = new RegExp(`/raw/(?:[^/\\s]+/)+${ATTACHMENT_DIRECTORY}/`);
const blobAttachmentPattern = new RegExp(`/blob/(?:[^/\\s]+/)+${ATTACHMENT_DIRECTORY}/`);
const githubHostPattern = /^(?:https?:)?\/\/(?:github\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ghe\.com)(?:\/|$)/;
const rawGithubContentPattern = new RegExp(
  `^(?:https?:)?//raw\\.(?:githubusercontent\\.com|[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.ghe\\.com)/[^/\\s]+/[^/\\s]+/(?:[^/\\s]+/)+${ATTACHMENT_DIRECTORY}/`,
);
const artifactBranchAttachmentPattern = new RegExp(`/${ARTIFACT_BRANCH_PREFIX}[^/\\s]+/${ATTACHMENT_DIRECTORY}/`);
const schemeOrProtocolRelative = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/;
const relativeAttachmentPattern = new RegExp(`(?:^|/)${ATTACHMENT_DIRECTORY}/`);
const markdownEscapePattern = /\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g;
const htmlAttributePrefixPattern = /^[a-z][a-z0-9_-]*=/i;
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

// Decode alternate URL spellings before recognizing the reserved path.
function normalizeDestination(text: string): { path: string; hasRawQuery: boolean } {
  const unescaped = text.replace(markdownEscapePattern, '$1');
  const withoutFragment = unescaped.split('#', 1)[0]!;
  const queryStart = withoutFragment.indexOf('?');
  const rawPath = queryStart >= 0 ? withoutFragment.slice(0, queryStart) : withoutFragment;
  const rawQuery = queryStart >= 0 ? withoutFragment.slice(queryStart + 1) : '';

  let decoded = decodePercentEscapes(rawPath);
  decoded = decoded.replace(/\\/g, '/');
  decoded = decoded.replace(/(^\/\/|[a-z][a-z0-9+.-]*:\/\/)|\/+/gi, (_match, prefix: string | undefined) => prefix ?? '/');
  for (let i = 0; ; i++) {
    const next = decoded.replace(/\/\.\//g, '/').replace(/\/[^/\s]+\/\.\.\//g, '/');
    if (next === decoded) break;
    if (i === 64) invalid();
    decoded = next;
  }

  const hasRawQuery = rawQuery.length > 0 && rawQuery
    .split(/[&;]/)
    .some((param) => decodePercentEscapes(param.split('=', 1)[0]!).toLowerCase() === 'raw');

  return { path: decoded.toLowerCase(), hasRawQuery };
}

function isRecognizedAttachmentHost(path: string, targetHost: string): boolean {
  if (githubHostPattern.test(path)) return true;
  const escaped = targetHost.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^(?:https?:)?//${escaped}(?:/|$)`).test(path);
}

const createReservedMatcher = (targetHost: string) => (text: string): boolean => {
  const { path, hasRawQuery } = normalizeDestination(text);
  return (isRecognizedAttachmentHost(path, targetHost)
    && (rawAttachmentPattern.test(path) || (hasRawQuery && blobAttachmentPattern.test(path))))
    || rawGithubContentPattern.test(path)
    || artifactBranchAttachmentPattern.test(path)
    || (!schemeOrProtocolRelative.test(path) && relativeAttachmentPattern.test(path));
};

function validateBodyUrls(body: string, urls: Set<string>, targetHost: string): void {
  const reservedDestination = createReservedMatcher(targetHost);
  const containsReservedUrl = (text: string): boolean => {
    const candidates = text.match(/(?:https?:\/\/|\/\/)[^\s<>"'`]+/gi) ?? [];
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
      const tag = text.slice(start, end + 1);
      const hasReservedPath = tag.split(/[\s"'<>`,]+/).some((part) =>
        reservedDestination(decodeHtmlEntities(part.replace(htmlAttributePrefixPattern, ''))));
      if (hasReservedPath && (end === text.length || /\b(?:src|srcset|href)\s*=/i.test(tag))) invalid();
      cursor = end + 1;
    }
  };

  const tokens = marked.lexer(body);
  const imageDescriptions = new WeakSet<object>();
  marked.walkTokens(tokens, (token) => {
    if (token.type === 'image' && !imageDescriptions.has(token)) {
      // Image descriptions render as alt text, not nested images.
      marked.walkTokens(token.tokens ?? [], (child) => { imageDescriptions.add(child); });
    }
  });

  const found = new Set<string>();
  marked.walkTokens(tokens, (token) => {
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

export function validateIssueAttachments(input: Publication): void {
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
      !/^[0-9a-f]{40}$/.test(receipt.commitSha) ||
      !receipt.repositoryPath.startsWith(`${ATTACHMENT_DIRECTORY}/`)
    ) {
      invalid();
    }
    try {
      assertArtifactPath('attachments', receipt.repositoryPath);
    } catch {
      invalid();
    }
    const path = receipt.repositoryPath.split('/').map(encodeURIComponent).join('/');
    const url = `https://${target.host}/${encodeURIComponent(target.scope)}/${encodeURIComponent(target.name)}/raw/${receipt.commitSha}/${path}`;
    if (urls.has(url)) invalid();
    urls.add(url);
  }

  validateBodyUrls(body, urls, target.host);
}
