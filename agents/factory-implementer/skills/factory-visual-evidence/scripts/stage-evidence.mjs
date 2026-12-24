#!/usr/bin/env node
import { copyFileSync, lstatSync, mkdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ATTACHMENT_MAX_BYTES = 10_485_760;
const MAX_ALT_CHARS = 240;
const MAX_PATH_CHARS = 300;
const MAX_MANIFEST_BYTES = 16_384;
const STAGING_PARENT_REL = '.software-factory';
const STAGING_REL_DIR = '.software-factory/visual-evidence';
const MANIFEST_REL_PATH = `${STAGING_REL_DIR}/manifest.json`;

const EXTENSION_MIME_MAP = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
};

class CliExit extends Error {
  constructor(payload, exitCode) {
    super('');
    this.payload = payload;
    this.exitCode = exitCode;
  }
}

function emit(payload, exitCode) {
  throw new CliExit(payload, exitCode);
}

function fail(diagnostics, exitCode = 1) {
  emit(
    {
      ok: false,
      manifestPath: MANIFEST_REL_PATH,
      before: null,
      after: null,
      diagnostics: Array.isArray(diagnostics) ? diagnostics : [diagnostics],
    },
    exitCode,
  );
}

function normalizeForCompare(pathValue) {
  const resolved = resolve(pathValue);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isStrictlyInside(rootCanonical, targetCanonical) {
  const rel = relative(normalizeForCompare(rootCanonical), normalizeForCompare(targetCanonical));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function hasBytes(buf, offset, expected) {
  if (buf.length < offset + expected.length) return false;
  for (let i = 0; i < expected.length; i += 1) {
    if (buf[offset + i] !== expected[i]) return false;
  }
  return true;
}

function detectMagicMime(bytes) {
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (hasBytes(bytes, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
    return 'image/png';
  }
  // JPEG: FF D8 FF
  if (hasBytes(bytes, 0, [0xff, 0xd8, 0xff])) {
    return 'image/jpeg';
  }
  // GIF: GIF87a or GIF89a
  if (
    hasBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x37, 0x61]) ||
    hasBytes(bytes, 0, [0x47, 0x49, 0x46, 0x38, 0x39, 0x61])
  ) {
    return 'image/gif';
  }
  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    hasBytes(bytes, 0, [0x52, 0x49, 0x46, 0x46]) &&
    hasBytes(bytes, 8, [0x57, 0x45, 0x42, 0x50])
  ) {
    return 'image/webp';
  }
  return null;
}

function validateAltText(raw, role, diagnostics) {
  if (typeof raw !== 'string' || raw.includes('\0')) {
    diagnostics.push(`Invalid ${role} alt text.`);
    return null;
  }
  const trimmed = raw.replace(/[\r\n\t]+/g, ' ').trim();
  if (trimmed.length === 0) {
    diagnostics.push(`The ${role} alt text must not be blank.`);
    return null;
  }
  if (/[\u0000-\u001f\u007f]/.test(trimmed)) {
    diagnostics.push(`The ${role} alt text contains unsupported control characters.`);
    return null;
  }
  if (trimmed.length > MAX_ALT_CHARS) {
    diagnostics.push(`The ${role} alt text exceeds ${MAX_ALT_CHARS} characters.`);
    return null;
  }
  return trimmed;
}

function sanitizeStagedFilename(sourceBase, role) {
  const ext = extname(sourceBase).toLowerCase();
  const rawStem = sourceBase.slice(0, sourceBase.length - ext.length);
  const safeStem = rawStem
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^[.-]+|[.-]+$/g, '') || 'screenshot';
  const prefix = `${role}-`;
  const combined = safeStem.toLowerCase().startsWith(prefix) ? safeStem : `${prefix}${safeStem}`;
  const maxStemLen = MAX_PATH_CHARS - ext.length;
  const boundedStem = combined.slice(0, Math.max(1, maxStemLen));
  return `${boundedStem}${ext}`;
}

function validateSourceImage(workspaceCanonical, rawPath, role, diagnostics) {
  if (typeof rawPath !== 'string' || rawPath.trim().length === 0 || rawPath.includes('\0')) {
    diagnostics.push(`The ${role} image path is invalid.`);
    return null;
  }

  const candidate = isAbsolute(rawPath) ? resolve(rawPath) : resolve(workspaceCanonical, rawPath);
  let canonicalPath;
  try {
    canonicalPath = realpathSync(candidate);
  } catch {
    diagnostics.push(`The ${role} image file does not exist or cannot be resolved.`);
    return null;
  }

  if (!isStrictlyInside(workspaceCanonical, canonicalPath)) {
    diagnostics.push(`The ${role} image path escapes the workspace root.`);
    return null;
  }

  let st;
  try {
    st = statSync(canonicalPath);
  } catch {
    diagnostics.push(`The ${role} image file cannot be read.`);
    return null;
  }

  if (!st.isFile()) {
    diagnostics.push(`The ${role} image path must be a regular file.`);
    return null;
  }

  if (st.size === 0) {
    diagnostics.push(`The ${role} image file is empty.`);
    return null;
  }

  if (st.size > ATTACHMENT_MAX_BYTES) {
    diagnostics.push(`The ${role} image file exceeds ${ATTACHMENT_MAX_BYTES} bytes.`);
    return null;
  }

  const ext = extname(canonicalPath).toLowerCase();
  if (!Object.hasOwn(EXTENSION_MIME_MAP, ext)) {
    diagnostics.push(`The ${role} image has an unsupported extension (${ext || 'none'}).`);
    return null;
  }
  const expectedMime = EXTENSION_MIME_MAP[ext];

  let bytes;
  try {
    bytes = readFileSync(canonicalPath);
  } catch {
    diagnostics.push(`Failed to read ${role} image bytes.`);
    return null;
  }

  if (bytes.length === 0 || bytes.length > ATTACHMENT_MAX_BYTES) {
    diagnostics.push(`The ${role} image size is outside allowed bounds.`);
    return null;
  }

  const detectedMime = detectMagicMime(bytes);
  if (detectedMime === null) {
    diagnostics.push(`The ${role} image header does not match any supported image format.`);
    return null;
  }

  if (detectedMime !== expectedMime) {
    diagnostics.push(`The ${role} image extension (${ext}) does not match detected content type (${detectedMime}).`);
    return null;
  }

  return { canonicalPath, ext, mimeType: detectedMime, sizeBytes: bytes.length };
}

function assertNotSymlinkDirectory(dirPath, label, diagnostics) {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      diagnostics.push(`${label} must be a regular directory, not a symlink.`);
      return false;
    }
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      diagnostics.push(`Could not inspect ${label}.`);
      return false;
    }
  }
  return true;
}

function assertNotSymlinkFile(filePath, label, diagnostics) {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink()) {
      diagnostics.push(`${label} must not be a symlink.`);
      return false;
    }
    if (!st.isFile()) {
      diagnostics.push(`${label} exists and is not a regular file.`);
      return false;
    }
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      diagnostics.push(`Could not inspect ${label}.`);
      return false;
    }
  }
  return true;
}

function planStagedImage(stagingCanonical, source, role, diagnostics) {
  const alreadyInStaging = normalizeForCompare(dirname(source.canonicalPath)) === normalizeForCompare(stagingCanonical);
  const destFileName = alreadyInStaging
    ? basename(source.canonicalPath)
    : sanitizeStagedFilename(basename(source.canonicalPath), role);

  if (destFileName.length === 0 || destFileName.length > MAX_PATH_CHARS || /[\\/\0]/.test(destFileName) || destFileName === '..' || destFileName === '.') {
    diagnostics.push(`Computed staged filename for ${role} is invalid.`);
    return null;
  }

  const destPath = resolve(stagingCanonical, destFileName);
  if (!isStrictlyInside(stagingCanonical, destPath)) {
    diagnostics.push(`Computed staged destination for ${role} escapes the staging directory.`);
    return null;
  }

  if (!assertNotSymlinkFile(destPath, `Staged ${role} image`, diagnostics)) {
    return null;
  }

  const sourceKey = normalizeForCompare(source.canonicalPath);
  let destKey = normalizeForCompare(destPath);
  let sameFile = false;
  try {
    const destCanonical = realpathSync(destPath);
    destKey = normalizeForCompare(destCanonical);
    sameFile = destKey === sourceKey;
  } catch {
    sameFile = false;
  }

  return { destFileName, destPath, destKey, sourcePath: source.canonicalPath, sourceKey, sameFile };
}

function parseCli(argv, cwd = process.cwd()) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        workspace: { type: 'string' },
        before: { type: 'string' },
        'before-alt': { type: 'string' },
        after: { type: 'string' },
        'after-alt': { type: 'string' },
      },
    }));
  } catch (error) {
    fail(error instanceof Error ? error.message : 'Invalid CLI arguments.', 2);
  }

  const missing = [];
  if (values.workspace === undefined) missing.push('--workspace');
  if (values.before === undefined) missing.push('--before');
  if (values['before-alt'] === undefined) missing.push('--before-alt');
  if (values.after === undefined) missing.push('--after');
  if (values['after-alt'] === undefined) missing.push('--after-alt');

  if (missing.length > 0) {
    fail(`Missing required option(s): ${missing.join(', ')}.`, 2);
  }

  if (!values.workspace.trim()) {
    fail('Option --workspace must not be empty.', 2);
  }

  return {
    workspacePath: resolve(cwd, values.workspace.trim()),
    beforeRaw: values.before,
    beforeAltRaw: values['before-alt'],
    afterRaw: values.after,
    afterAltRaw: values['after-alt'],
  };
}

function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const { workspacePath, beforeRaw, beforeAltRaw, afterRaw, afterAltRaw } = parseCli(argv, cwd);
  const diagnostics = [];

  let workspaceCanonical;
  try {
    const st = statSync(workspacePath);
    if (!st.isDirectory()) {
      fail('Workspace path is not a directory.', 1);
    }
    workspaceCanonical = realpathSync(workspacePath);
  } catch {
    fail('Workspace directory does not exist or cannot be accessed.', 1);
  }

  const beforeAlt = validateAltText(beforeAltRaw, 'before', diagnostics);
  const afterAlt = validateAltText(afterAltRaw, 'after', diagnostics);
  const beforeSource = validateSourceImage(workspaceCanonical, beforeRaw, 'before', diagnostics);
  const afterSource = validateSourceImage(workspaceCanonical, afterRaw, 'after', diagnostics);

  const parentDir = resolve(workspaceCanonical, STAGING_PARENT_REL);
  const stagingDir = resolve(workspaceCanonical, STAGING_REL_DIR);
  assertNotSymlinkDirectory(parentDir, STAGING_PARENT_REL, diagnostics);
  assertNotSymlinkDirectory(stagingDir, STAGING_REL_DIR, diagnostics);

  if (diagnostics.length > 0 || !beforeAlt || !afterAlt || !beforeSource || !afterSource) {
    fail(diagnostics, 1);
  }

  mkdirSync(stagingDir, { recursive: true });
  const stagingCanonical = realpathSync(stagingDir);
  if (!isStrictlyInside(workspaceCanonical, stagingCanonical)) {
    fail('Visual evidence staging directory resolved outside workspace root.', 1);
  }

  const beforePlan = planStagedImage(stagingCanonical, beforeSource, 'before', diagnostics);
  const afterPlan = planStagedImage(stagingCanonical, afterSource, 'after', diagnostics);
  if (diagnostics.length > 0 || !beforePlan || !afterPlan) {
    fail(diagnostics, 1);
  }

  if (beforePlan.sourceKey === afterPlan.sourceKey) {
    diagnostics.push('Before and after screenshots must be distinct files.');
  }
  if (beforePlan.destKey === afterPlan.destKey) {
    diagnostics.push(`Staged before and after destinations collide (${beforePlan.destFileName}).`);
  }
  if (!beforePlan.sameFile && beforePlan.destKey === afterPlan.sourceKey) {
    diagnostics.push(`Staging before screenshot would overwrite the after source file (${beforePlan.destFileName}).`);
  }
  if (!afterPlan.sameFile && afterPlan.destKey === beforePlan.sourceKey) {
    diagnostics.push(`Staging after screenshot would overwrite the before source file (${afterPlan.destFileName}).`);
  }
  if (diagnostics.length > 0) {
    fail(diagnostics, 1);
  }

  if (!beforePlan.sameFile) {
    copyFileSync(beforePlan.sourcePath, beforePlan.destPath);
  }
  if (!afterPlan.sameFile) {
    copyFileSync(afterPlan.sourcePath, afterPlan.destPath);
  }

  const manifestFullPath = resolve(stagingCanonical, 'manifest.json');
  if (!assertNotSymlinkFile(manifestFullPath, 'manifest.json', diagnostics)) {
    fail(diagnostics, 1);
  }

  const manifest = {
    before: { path: beforePlan.destFileName, alt: beforeAlt },
    after: { path: afterPlan.destFileName, alt: afterAlt },
  };
  const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
  if (Buffer.byteLength(manifestText, 'utf8') > MAX_MANIFEST_BYTES) {
    fail(`Manifest exceeds ${MAX_MANIFEST_BYTES} bytes.`, 1);
  }

  writeFileSync(manifestFullPath, manifestText, 'utf8');

  emit(
    {
      ok: true,
      manifestPath: MANIFEST_REL_PATH,
      before: manifest.before,
      after: manifest.after,
      diagnostics: [],
    },
    0,
  );
}

export function runCli(argv, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  try {
    main(argv, cwd);
    return { exitCode: 0, stdout: '', stderr: '' };
  } catch (error) {
    if (error instanceof CliExit) {
      return {
        exitCode: error.exitCode,
        stdout: `${JSON.stringify(error.payload, null, 2)}\n`,
        stderr: '',
      };
    }
    throw error;
  }
}

const isMain =
  process.argv[1] !== undefined &&
  (() => {
    try {
      return realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
    } catch {
      return false;
    }
  })();

if (isMain) {
  const result = runCli(process.argv.slice(2));
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.stdout) {
    process.stdout.write(result.stdout, () => {
      process.exit(result.exitCode);
    });
  } else {
    process.exit(result.exitCode);
  }
}
