import { createHash } from 'node:crypto';
import { lstat, readdir, readFile, realpath, rm, rmdir, stat } from 'node:fs/promises';
import { basename, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../../../../shared/core/schemas.js';
import {
  ATTACHMENT_MAX_BYTES,
  sanitizeAttachmentDisplayName,
  type AttachmentMimeType,
} from '../../../../../shared/slices/artifacts/attachments.js';
import { validateVisualEvidence } from '../../instructions/visual-evidence-policy.js';
import { neutralizeGitHubText } from '../../instructions/primitives.js';
import { validateAttachmentImage } from '../../../artifacts/module.js';
import { localImagePattern } from '../../../../../shared/slices/artifacts/attachments.js';
import { proceed, type EffectsRunner } from '../../effects-runner.js';
import { marker } from '../../instructions/shared-instructions.js';
import type { PhaseContext } from '../../phase.js';
import type { PullInfo, RunRecord } from '../../types.js';
import type { PullRequestHostPort } from './host-port.js';

/** Workspace-relative staging directory (`.software-factory/visual-evidence`) for screenshots. */
export const visualEvidenceStagingDir = '.software-factory/visual-evidence';

const MAX_MANIFEST_BYTES = 16_384;
const WINDOWS_DRIVE_PATTERN = /^[a-zA-Z]:/;
const MARKDOWN_FENCE_OPEN = /^ {0,3}(`{3,}|~{3,})(.*)$/;
const MARKDOWN_FENCE_CLOSE = /^ {0,3}(`{3,}|~{3,})[ \t]*$/;
const LEVEL_1_OR_2_HEADING = /^[ \t]{0,3}(#{1,2})[ \t]+(.+?)[ \t]*#*[ \t]*$/;

const EXTENSION_MIME_MAP: Readonly<Record<string, AttachmentMimeType>> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

const manifestEntrySchema = strictObject({
  path: Type.String({ minLength: 1, maxLength: 300, pattern: '\\S' }),
  alt: Type.String({ minLength: 1, maxLength: 240, pattern: '\\S' }),
});

const manifestSchema = strictObject({
  before: manifestEntrySchema,
  after: manifestEntrySchema,
});

type VisualEvidenceManifest = Static<typeof manifestSchema>;

export interface VisualEvidenceUploader {
  upload(input: {
    requesterId: string;
    connectionId: string;
    runId: string;
    key: string;
    bytes: Buffer;
    mimeType: AttachmentMimeType;
    displayName: string;
  }): Promise<{ url: string }>;
}

export type VisualEvidencePublishResult =
  | { status: 'none' }
  | { status: 'published'; body: string }
  | { status: 'pending' }
  | { status: 'failed'; reason: string };

function normalizeForCompare(pathValue: string): string {
  const resolved = resolve(pathValue);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isStrictlyInside(rootCanonical: string, targetCanonical: string): boolean {
  const rel = relative(normalizeForCompare(rootCanonical), normalizeForCompare(targetCanonical));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function inferMimeType(filePath: string): AttachmentMimeType | null {
  const ext = extname(filePath).toLowerCase();
  return Object.hasOwn(EXTENSION_MIME_MAP, ext) ? EXTENSION_MIME_MAP[ext]! : null;
}

function isSafeRelativeStagingPath(rawPath: string): boolean {
  if (rawPath.length === 0 || rawPath.includes('\0')) return false;
  if (rawPath.startsWith('/') || rawPath.startsWith('\\') || WINDOWS_DRIVE_PATTERN.test(rawPath) || isAbsolute(rawPath)) {
    return false;
  }
  const segments = rawPath.split(/[\\/]/);
  return !segments.some((segment) => segment === '..');
}

function isValidImageUrl(url: string): boolean {
  if (localImagePattern.test(url)) return true;
  if (url.length === 0 || /[\s()<>]/.test(url)) return false;
  try {
    const parsed = new URL(url);
    return (parsed.protocol === 'https:' || parsed.protocol === 'http:') && parsed.hostname.length > 0;
  } catch {
    return false;
  }
}

function sanitizeAltText(rawAlt: string, label: 'Before' | 'After'): string {
  const cleaned = neutralizeGitHubText(rawAlt)
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/[\[\]<>]/g, '')
    .replace(/\\+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  const startsWithLabel = label === 'Before' ? /^before\b/i : /^after\b/i;
  return startsWithLabel.test(cleaned) ? cleaned : `${label}: ${cleaned}`;
}

function findBeforeAndAfterSection(body: string): { start: number; end: number } | null {
  let activeFence: { char: string; length: number } | null = null;
  let inHtmlComment = false;
  let sectionStart: number | null = null;
  let offset = 0;

  while (offset <= body.length) {
    const nl = body.indexOf('\n', offset);
    const lineEnd = nl === -1 ? body.length : nl;
    const rawLine = body.slice(offset, lineEnd);
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine;
    const nextOffset = nl === -1 ? body.length + 1 : nl + 1;

    if (activeFence) {
      const closeMatch = MARKDOWN_FENCE_CLOSE.exec(line);
      if (closeMatch && closeMatch[1]![0] === activeFence.char && closeMatch[1]!.length >= activeFence.length) {
        activeFence = null;
      }
      offset = nextOffset;
      continue;
    }

    if (inHtmlComment) {
      if (line.includes('-->')) inHtmlComment = false;
      offset = nextOffset;
      continue;
    }

    if (/^ {0,3}<!--/.test(line)) {
      if (!line.includes('-->')) inHtmlComment = true;
      offset = nextOffset;
      continue;
    }

    const openMatch = MARKDOWN_FENCE_OPEN.exec(line);
    if (openMatch) {
      const fenceMarker = openMatch[1]!;
      const char = fenceMarker[0]!;
      const info = openMatch[2]!.trim();
      if (char === '~' || !info.includes('`')) {
        activeFence = { char, length: fenceMarker.length };
        offset = nextOffset;
        continue;
      }
    }

    const headingMatch = LEVEL_1_OR_2_HEADING.exec(line);
    if (headingMatch) {
      const level = headingMatch[1]!.length;
      const text = headingMatch[2]!.trim().toLowerCase();
      if (sectionStart !== null) {
        return { start: sectionStart, end: offset };
      }
      if (level === 2 && text === 'before and after') {
        sectionStart = offset;
      }
    }

    offset = nextOffset;
  }

  return sectionStart !== null ? { start: sectionStart, end: body.length } : null;
}

function extractBeforeAndAfterSection(body: string): string | null {
  const section = findBeforeAndAfterSection(body);
  return section === null ? null : body.slice(section.start, section.end).replace(/\r\n/g, '\n').trim();
}

function stripPriorPullBodyMarkers(body: string, runId: string, pullNumber: number): string {
  const pattern = new RegExp(
    `^[ \\t]*<!-- software-factory run=${escapeRegExp(runId)} subject=pull-body:${pullNumber}:[0-9a-f]+ -->[ \\t]*\\r?\\n?`,
    'gm',
  );
  return body.replace(pattern, '').trimEnd();
}

function mergeSectionIntoBody(
  existingBody: string,
  sectionBody: string,
  runId: string,
  pullNumber: number,
  tag: string,
): string {
  const cleaned = stripPriorPullBodyMarkers(existingBody, runId, pullNumber);
  const existingSection = findBeforeAndAfterSection(cleaned);

  let merged: string;
  if (existingSection) {
    const before = cleaned.slice(0, existingSection.start).trimEnd();
    const after = cleaned.slice(existingSection.end).trimStart();
    const parts = [
      ...(before ? [before] : []),
      sectionBody,
      ...(after ? [after] : []),
    ];
    merged = parts.join('\n\n');
  } else {
    const trimmed = cleaned.trimEnd();
    merged = trimmed ? `${trimmed}\n\n${sectionBody}` : sectionBody;
  }

  return `${merged.trimEnd()}\n\n${tag}`;
}

async function readAndValidateStagedImage(
  stagingCanonical: string,
  entry: VisualEvidenceManifest['before'],
  role: 'before' | 'after',
): Promise<{ ok: true; bytes: Buffer; mimeType: AttachmentMimeType; contentDigest: string; displayName: string } | { ok: false; reason: string }> {
  if (!isSafeRelativeStagingPath(entry.path)) {
    return { ok: false, reason: `Visual evidence ${role} path escapes staging directory.` };
  }

  const candidate = resolve(stagingCanonical, entry.path);
  if (!isStrictlyInside(stagingCanonical, candidate)) {
    return { ok: false, reason: `Visual evidence ${role} path escapes staging directory.` };
  }

  let canonicalPath: string;
  try {
    canonicalPath = await realpath(candidate);
  } catch {
    return { ok: false, reason: `Visual evidence ${role} image could not be found.` };
  }

  if (!isStrictlyInside(stagingCanonical, canonicalPath)) {
    return { ok: false, reason: `Visual evidence ${role} symlink escapes staging directory.` };
  }

  const fileStat = await stat(canonicalPath);
  if (!fileStat.isFile()) {
    return { ok: false, reason: `Visual evidence ${role} path is not a regular file.` };
  }
  if (fileStat.size === 0 || fileStat.size > ATTACHMENT_MAX_BYTES) {
    return { ok: false, reason: `Visual evidence ${role} image size is outside allowed bounds.` };
  }

  const declaredMimeType = inferMimeType(canonicalPath);
  if (declaredMimeType === null) {
    return { ok: false, reason: `Visual evidence ${role} image has an unsupported file extension.` };
  }

  const bytes = await readFile(canonicalPath);

  try {
    const validated = await validateAttachmentImage(bytes, declaredMimeType);
    return {
      ok: true,
      bytes,
      mimeType: validated.mimeType,
      contentDigest: validated.contentDigest,
      displayName: sanitizeAttachmentDisplayName(basename(canonicalPath)),
    };
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'ATTACHMENT_INVALID_IMAGE';
    return { ok: false, reason: `Visual evidence ${role} image failed validation (${detail}).` };
  }
}

async function cleanupStagingDir(workspacePath: string, stagingPath: string): Promise<void> {
  const parentDir = resolve(workspacePath, '.software-factory');
  try {
    const parentStat = await lstat(parentDir);
    if (parentStat.isSymbolicLink()) {
      await rm(parentDir, { recursive: true, force: true });
      return;
    }
    await rm(stagingPath, { recursive: true, force: true });
    const remaining = await readdir(parentDir);
    if (remaining.length === 0) {
      await rmdir(parentDir);
    }
  } catch {
    // Cleanup is best-effort if paths were already removed or inaccessible.
  }
}

/** Validates staged screenshots, uploads them to the artifact branch, and updates the PR body. */
export async function publishStagedVisualEvidence(input: {
  run: RunRecord;
  pull: PullInfo;
  publicationId: string;
  workspacePath: string;
  host: Pick<PullRequestHostPort, 'pull' | 'updatePull'>;
  effects: EffectsRunner;
  phaseCtx: PhaseContext;
  uploader: VisualEvidenceUploader | null;
}): Promise<VisualEvidencePublishResult> {
  const { run, pull, publicationId, workspacePath, host, effects, phaseCtx, uploader } = input;
  const parentDir = resolve(workspacePath, '.software-factory');
  const stagingPath = resolve(workspacePath, visualEvidenceStagingDir);

  let stagingLstat;
  try {
    stagingLstat = await lstat(stagingPath);
  } catch {
    return { status: 'none' };
  }

  let preserveStaging = false;
  try {
    const parentLstat = await lstat(parentDir);
    if (parentLstat.isSymbolicLink() || !parentLstat.isDirectory()) {
      return { status: 'failed', reason: 'Visual evidence parent directory must not be a symlink.' };
    }
    if (stagingLstat.isSymbolicLink() || !stagingLstat.isDirectory()) {
      return { status: 'failed', reason: 'Visual evidence staging directory must be a regular directory.' };
    }

    const stagingCanonical = await realpath(stagingPath);
    const manifestPath = resolve(stagingCanonical, 'manifest.json');
    let manifestLstat;
    try {
      manifestLstat = await lstat(manifestPath);
    } catch {
      return { status: 'failed', reason: 'Missing visual evidence manifest.json.' };
    }
    if (manifestLstat.isSymbolicLink() || !manifestLstat.isFile()) {
      return { status: 'failed', reason: 'Visual evidence manifest.json must be a regular file.' };
    }
    if (manifestLstat.size === 0 || manifestLstat.size > MAX_MANIFEST_BYTES) {
      return { status: 'failed', reason: 'Visual evidence manifest.json exceeds size limit.' };
    }

    const manifestBytes = await readFile(manifestPath);

    let parsedManifest: unknown;
    try {
      parsedManifest = JSON.parse(manifestBytes.toString('utf8'));
    } catch {
      return { status: 'failed', reason: 'Visual evidence manifest.json is not valid JSON.' };
    }

    if (!Value.Check(manifestSchema, parsedManifest)) {
      return { status: 'failed', reason: 'Visual evidence manifest.json failed schema validation.' };
    }
    const manifest: VisualEvidenceManifest = parsedManifest;

    const beforeImage = await readAndValidateStagedImage(stagingCanonical, manifest.before, 'before');
    if (!beforeImage.ok) return { status: 'failed', reason: beforeImage.reason };

    const afterImage = await readAndValidateStagedImage(stagingCanonical, manifest.after, 'after');
    if (!afterImage.ok) return { status: 'failed', reason: afterImage.reason };

    const beforeAlt = sanitizeAltText(manifest.before.alt, 'Before');
    const afterAlt = sanitizeAltText(manifest.after.alt, 'After');
    const preflightSection = [
      '## Before and after',
      '',
      '### Before',
      `![${beforeAlt}](https://example.invalid/before.png)`,
      '',
      '### After',
      `![${afterAlt}](https://example.invalid/after.png)`,
    ].join('\n');
    const preflightValidation = validateVisualEvidence(preflightSection, 'completion');
    if (!preflightValidation.valid) {
      return { status: 'failed', reason: preflightValidation.problems[0]!.message };
    }

    if (uploader === null) {
      return { status: 'failed', reason: 'Visual evidence uploader is unavailable.' };
    }

    let beforeUpload: { url: string };
    let afterUpload: { url: string };
    try {
      beforeUpload = await uploader.upload({
        requesterId: run.requesterId,
        connectionId: run.connectionId,
        runId: run.id,
        key: `visual-evidence:${run.id}:${pull.number}:before:${beforeImage.contentDigest.slice(0, 16)}`,
        bytes: beforeImage.bytes,
        mimeType: beforeImage.mimeType,
        displayName: beforeImage.displayName,
      });
      afterUpload = await uploader.upload({
        requesterId: run.requesterId,
        connectionId: run.connectionId,
        runId: run.id,
        key: `visual-evidence:${run.id}:${pull.number}:after:${afterImage.contentDigest.slice(0, 16)}`,
        bytes: afterImage.bytes,
        mimeType: afterImage.mimeType,
        displayName: afterImage.displayName,
      });
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      return { status: 'failed', reason: `Failed to upload visual evidence (${detail}).` };
    }

    if (!isValidImageUrl(beforeUpload.url) || !isValidImageUrl(afterUpload.url)) {
      return { status: 'failed', reason: 'Visual evidence uploader returned an invalid image URL.' };
    }

    const sectionBody = [
      '## Before and after',
      '',
      '### Before',
      `![${beforeAlt}](${beforeUpload.url})`,
      '',
      '### After',
      `![${afterAlt}](${afterUpload.url})`,
    ].join('\n');

    const contentHash = createHash('sha256')
      .update(`${publicationId}\0${sectionBody}`, 'utf8')
      .digest('hex')
      .slice(0, 16);
    const subject = `pull-body:${pull.number}:${contentHash}`;
    const tag = marker(run.id, subject);

    const latestPull = await host.pull(pull.number);
    if (latestPull === null || latestPull.state !== 'open') {
      return { status: 'failed', reason: 'Pull request is no longer open.' };
    }

    const initialBody = pull.body ?? '';
    const latestBody = latestPull.body ?? '';
    if (latestBody !== initialBody) {
      const initialSection = extractBeforeAndAfterSection(stripPriorPullBodyMarkers(initialBody, run.id, pull.number));
      const latestSection = extractBeforeAndAfterSection(stripPriorPullBodyMarkers(latestBody, run.id, pull.number));
      const isOwnPriorPublication = latestBody.includes(tag) && latestSection === sectionBody;
      if (latestSection !== initialSection && !isOwnPriorPublication) {
        return {
          status: 'failed',
          reason: 'Pull request description visual evidence was modified concurrently; review and recheck.',
        };
      }
    }

    const nextBody = mergeSectionIntoBody(latestBody, sectionBody, run.id, pull.number, tag);

    const validation = validateVisualEvidence(nextBody, 'completion');
    if (!validation.valid) {
      return { status: 'failed', reason: validation.problems[0]!.message };
    }

    const effectResult = await effects.perform(
      phaseCtx,
      { pieceId: null, kind: 'update_pull_body', subject },
      async () => {
        await host.updatePull(pull.number, { body: nextBody });
        return contentHash;
      },
    );

    if (effectResult.status === 'failed') {
      return { status: 'failed', reason: `Failed to update pull request description (${effectResult.code}).` };
    }

    const confirmedRef = proceed(phaseCtx, effectResult);
    if (confirmedRef === null) {
      preserveStaging = true;
      return { status: 'pending' };
    }

    return { status: 'published', body: nextBody };
  } finally {
    if (!preserveStaging) {
      await cleanupStagingDir(workspacePath, stagingPath);
    }
  }
}
