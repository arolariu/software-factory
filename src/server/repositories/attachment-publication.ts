import { marked } from 'marked';
import { assertArtifactPath } from '../../shared/artifacts.js';
import {
  ARTIFACT_ATTACHMENT_DIRECTORY,
  ATTACHMENT_DIRECTORY,
  ATTACHMENT_MAX_COUNT,
} from '../../shared/attachments.js';
import { ApiFailure } from '../http/problems.js';
import type { Requester } from '../http/portal-modules.js';
import type { ArtifactEffectStore } from './artifact-effects.js';
import type { AttachmentEffectStore } from './attachment-effects.js';

type Publication = {
  store: Pick<AttachmentEffectStore, 'get'>;
  requester: Requester;
  connectionId: string;
  target: { host: string; scope: string; name: string };
  body: string | undefined;
  batchId: string | undefined;
  receiptIds: string[] | undefined;
};

type ArtifactPublication = {
  store: Pick<ArtifactEffectStore, 'get'>;
  requester: Requester;
  connectionId: string;
  target: { host: string; scope: string; name: string };
  body: string | undefined;
  batchId: string | undefined;
  receiptIds: string[] | undefined;
};

const invalid = (): never => { throw new ApiFailure('INVALID_REQUEST'); };
const artifactReservedPattern = new RegExp(`(?:^|/)${ARTIFACT_ATTACHMENT_DIRECTORY}/`);

// Decode alternate URL spellings before recognizing the reserved path.
function normalizeDestination(text: string): string {
  let decoded = text.split(/[?#]/, 1)[0]!.replace(/\\([!"#$%&'()*+,\-./:;<=>?@[\\\]^_`{|}~])/g, '$1');
  for (let i = 0; i < 3; i++) {
    const next = decoded.replace(/%([0-9a-f]{2})/gi, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
    if (next === decoded) break;
    decoded = next;
  }
  decoded = decoded.replace(/\\/g, '/');
  for (let i = 0; ; i++) {
    const next = decoded.replace(/\/\.\//g, '/').replace(/\/[^/\s]+\/\.\.\//g, '/');
    if (next === decoded) break;
    if (i === 64) invalid();
    decoded = next;
  }
  return decoded.toLowerCase();
}

const reservedLegacyDestination = (text: string): boolean =>
  normalizeDestination(text).includes(`${ATTACHMENT_DIRECTORY}/`);

const reservedArtifactDestination = (text: string): boolean =>
  artifactReservedPattern.test(normalizeDestination(text));

function validateBodyUrls(body: string, urls: Set<string>, isReserved: (text: string) => boolean): void {
  const containsReservedUrl = (text: string): boolean => {
    const candidates = text.match(/(?:https?:\/\/|\/\/)[^\s<>"'`]+/gi) ?? [];
    return candidates.some(isReserved);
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
      const hasReservedPath = tag.split(/[\s"'<>`,]+/).some(isReserved);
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
      if (!isReserved(token.href)) return;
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

  const urls = new Set<string>();
  for (const id of ids) {
    const receipt = store.get(id);
    if (!receipt) throw new ApiFailure('INVALID_REQUEST');
    if (receipt.userId !== requester.id || receipt.connectionId !== connectionId ||
      receipt.uploadBatchId !== batchId || receipt.state !== 'confirmed' || receipt.host !== target.host ||
      !receipt.commitSha || !/^[0-9a-f]{40}$/.test(receipt.commitSha) ||
      !receipt.repositoryPath.startsWith(`${ATTACHMENT_DIRECTORY}/`)) invalid();
    const path = receipt.repositoryPath.split('/').map(encodeURIComponent).join('/');
    const url = `https://${target.host}/${encodeURIComponent(target.scope)}/${encodeURIComponent(target.name)}/raw/${receipt.commitSha}/${path}`;
    if (urls.has(url)) invalid();
    urls.add(url);
  }

  validateBodyUrls(body, urls, reservedLegacyDestination);
}

export function validateArtifactIssueAttachments(input: ArtifactPublication): void {
  const { store, requester, connectionId, target, body = '', batchId, receiptIds } = input;
  if ((batchId === undefined) !== (receiptIds === undefined)) invalid();
  const ids = receiptIds ?? [];
  if (ids.length > ATTACHMENT_MAX_COUNT || new Set(ids).size !== ids.length) invalid();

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
      !receipt.repositoryPath.startsWith(`${ARTIFACT_ATTACHMENT_DIRECTORY}/`)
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

  validateBodyUrls(body, urls, reservedArtifactDestination);
}
