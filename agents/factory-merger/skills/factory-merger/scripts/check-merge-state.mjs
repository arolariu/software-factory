#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { closeSync, existsSync, lstatSync, openSync, readdirSync, readFileSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const NULL_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';
const BINARY_PROBE_BYTES = 8 * 1024;
const SHA_PATTERN = /^(?:[0-9a-fA-F]{40}|[0-9a-fA-F]{64})$/;
const CONFIG_SHA256_PATTERN = /^[0-9a-fA-F]{64}$/;
const CONFLICT_MARKER_RE = /^(?:<{7,}|\|{7,}|>{7,})(?:[ \t]|$)/;
const CONFLICT_SEPARATOR_RE = /^={7,}$/;
const SETEXT_DOC_EXT_RE = /\.(?:md|markdown|mdx|rst)$/i;
const ALLOWED_GIT_ENV_KEYS = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'PATHEXT'];
const DANGEROUS_LOCAL_CONFIG_KEYS = new Set([
  'core.fsmonitor',
  'core.sshcommand',
  'core.pager',
  'core.editor',
  'core.askpass',
  'credential.helper',
  'diff.external',
  'extensions.worktreeconfig',
  'http.extraheader',
  'include.path',
]);
const DANGEROUS_LOCAL_CONFIG_PREFIXES = ['alias.', 'filter.', 'includeif.', 'credential.'];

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

function emptyPayload(mode, diagnostics) {
  return {
    ok: false,
    mode,
    headSha: null,
    baseSha: null,
    headMoved: false,
    baseMoved: false,
    mergeInProgress: false,
    unmergedFiles: [],
    conflictMarkers: [],
    forbiddenPaths: [],
    dirtyFiles: [],
    diagnostics,
  };
}

function failUsage(message, mode = 'clean') {
  emit(emptyPayload(mode, [message]), 2);
}

function normalizeRelPath(raw) {
  let normalized = process.platform === 'win32' ? raw.replace(/\\/g, '/') : raw;
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function normalizeForCompare(pathValue) {
  const resolved = resolve(pathValue);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isStrictlyInside(rootCanonical, targetCanonical) {
  const rel = relative(normalizeForCompare(rootCanonical), normalizeForCompare(targetCanonical));
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

function isGitMetadataPath(relPath) {
  const lower = relPath.toLowerCase();
  return lower.split('/').includes('.git');
}

function isWorkflowPath(relPath) {
  const lower = relPath.toLowerCase();
  return lower === '.github/workflows' || lower.startsWith('.github/workflows/');
}

const SAFE_GIT_FLAGS = [
  '-c', `core.hooksPath=${NULL_HOOKS_PATH}`,
  '-c', 'core.fsmonitor=false',
  '-c', 'core.quotepath=false',
];

function buildGitEnv(sourceEnv = process.env) {
  const env = {};
  for (const key of ALLOWED_GIT_ENV_KEYS) {
    const value = sourceEnv[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = NULL_HOOKS_PATH;
  return env;
}

const ISOLATED_GIT_ENV = buildGitEnv();
let activeGitEnv = ISOLATED_GIT_ENV;

function runGit(cwd, args) {
  return execFileSync('git', [...SAFE_GIT_FLAGS, ...args], {
    cwd,
    env: activeGitEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  });
}

function runGitBufferOrNull(cwd, args) {
  try {
    return execFileSync('git', [...SAFE_GIT_FLAGS, ...args], {
      cwd,
      env: activeGitEnv,
      encoding: null,
      stdio: ['ignore', 'pipe', 'pipe'],
      maxBuffer: 32 * 1024 * 1024,
    });
  } catch {
    return null;
  }
}

function readGitObjectOid(cwd, spec) {
  try {
    return runGit(cwd, ['rev-parse', '--verify', '--quiet', spec]).trim();
  } catch {
    return null;
  }
}

function parseNullPathList(output) {
  const paths = [];
  for (const token of output.split('\0')) {
    if (!token) continue;
    const normalized = normalizeRelPath(token);
    if (normalized) paths.push(normalized);
  }
  return paths;
}

function parseStatusPorcelainZ(output) {
  const dirty = new Set();
  const statusByPath = new Map();
  const tokens = output.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    if (x === '!' && y === '!') continue;
    const path1 = normalizeRelPath(token.slice(3));
    if (path1) {
      dirty.add(path1);
      statusByPath.set(path1, `${x}${y}`);
    }
    if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
      i += 1;
      const orig = tokens[i] ? normalizeRelPath(tokens[i]) : '';
      if (orig) dirty.add(orig);
    }
  }
  return { dirtyFiles: [...dirty].sort(), statusByPath };
}

function isBinaryBuffer(buf) {
  return buf.subarray(0, Math.min(buf.length, BINARY_PROBE_BYTES)).includes(0);
}

function isMarkerlessUnmergedConflict(workspaceCanonical, relPath, statusCode) {
  // Only both-modified (UU) regular text files reliably receive textual conflict markers from git merge.
  if (statusCode !== 'UU') return true;
  const fullPath = join(workspaceCanonical, relPath);
  let real;
  try {
    const lst = lstatSync(fullPath);
    if (!lst.isFile()) return true;
    real = realpathSync(fullPath);
    if (!isStrictlyInside(workspaceCanonical, real)) return true;
    if (isBinaryFile(real)) return true;
  } catch {
    return true;
  }
  const ours = runGitBufferOrNull(workspaceCanonical, ['show', `:2:${relPath}`]);
  const theirs = runGitBufferOrNull(workspaceCanonical, ['show', `:3:${relPath}`]);
  if (ours === null || theirs === null) return true;
  return isBinaryBuffer(ours) || isBinaryBuffer(theirs);
}

function isBinaryFile(fullPath) {
  const fd = openSync(fullPath, 'r');
  try {
    const probe = Buffer.allocUnsafe(BINARY_PROBE_BYTES);
    const bytesRead = readSync(fd, probe, 0, BINARY_PROBE_BYTES, 0);
    return probe.subarray(0, bytesRead).includes(0);
  } finally {
    closeSync(fd);
  }
}

function scanFilesForConflictMarkers(workspaceCanonical, candidatePaths, diagnostics) {
  const markers = [];
  let failed = false;

  for (const relPath of [...new Set(candidatePaths)].sort()) {
    if (isGitMetadataPath(relPath)) continue;
    const fullPath = join(workspaceCanonical, relPath);
    let lst;
    try {
      lst = lstatSync(fullPath);
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        // Intentionally deleted candidate file.
        continue;
      }
      failed = true;
      diagnostics.push(`Could not inspect candidate file for conflict markers: ${relPath}.`);
      continue;
    }

    if (lst.isDirectory()) {
      continue;
    }

    let real;
    try {
      real = realpathSync(fullPath);
    } catch {
      failed = true;
      diagnostics.push(`Could not resolve candidate file for conflict markers: ${relPath}.`);
      continue;
    }

    if (!isStrictlyInside(workspaceCanonical, real)) {
      failed = true;
      diagnostics.push(`Candidate file resolves outside workspace root: ${relPath}.`);
      continue;
    }

    let targetStat;
    try {
      targetStat = statSync(real);
    } catch {
      failed = true;
      diagnostics.push(`Could not stat candidate file for conflict markers: ${relPath}.`);
      continue;
    }
    if (!targetStat.isFile()) continue;

    let binary;
    try {
      binary = isBinaryFile(real);
    } catch {
      failed = true;
      diagnostics.push(`Could not read candidate file for conflict markers: ${relPath}.`);
      continue;
    }
    if (binary) continue;

    let content;
    try {
      content = readFileSync(real, 'utf8');
    } catch {
      failed = true;
      diagnostics.push(`Could not read candidate file for conflict markers: ${relPath}.`);
      continue;
    }

    const lines = content.split(/\r?\n/);
    const isSetextDoc = SETEXT_DOC_EXT_RE.test(relPath);
    let conflictDepth = 0;
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const match = CONFLICT_MARKER_RE.exec(line);
      if (match) {
        const marker = match[0].trim();
        markers.push({
          path: relPath,
          line: i + 1,
          marker,
        });
        if (marker.startsWith('<')) {
          conflictDepth += 1;
        } else if (marker.startsWith('>')) {
          conflictDepth = Math.max(0, conflictDepth - 1);
        }
      } else {
        const sepMatch = CONFLICT_SEPARATOR_RE.exec(line);
        if (sepMatch) {
          // Genuine Setext H1 underlines appear only in Markdown/reST files immediately after a non-blank text line.
          const isSetextUnderline =
            conflictDepth === 0 && isSetextDoc && i > 0 && lines[i - 1].trim().length > 0;
          if (!isSetextUnderline) {
            markers.push({
              path: relPath,
              line: i + 1,
              marker: sepMatch[0],
            });
          }
        }
      }
    }
  }

  return { markers, failed };
}

function loadTreeOids(workspaceCanonical, ref) {
  let output;
  try {
    output = runGit(workspaceCanonical, ['ls-tree', '-r', '-z', ref]);
  } catch {
    return null;
  }
  const map = new Map();
  for (const entry of output.split('\0')) {
    if (!entry) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx).split(' ');
    const oid = meta[2];
    const relPath = normalizeRelPath(entry.slice(tabIdx + 1));
    if (oid && relPath) {
      map.set(relPath, oid);
    }
  }
  return map;
}

function loadIndexStage0Oids(workspaceCanonical) {
  let output;
  try {
    output = runGit(workspaceCanonical, ['ls-files', '--stage', '-z']);
  } catch {
    return null;
  }
  const map = new Map();
  for (const entry of output.split('\0')) {
    if (!entry) continue;
    const tabIdx = entry.indexOf('\t');
    if (tabIdx === -1) continue;
    const meta = entry.slice(0, tabIdx).split(' ');
    const oid = meta[1];
    const stage = meta[2];
    if (stage !== '0') continue;
    const relPath = normalizeRelPath(entry.slice(tabIdx + 1));
    if (oid && relPath) {
      map.set(relPath, oid);
    }
  }
  return map;
}

function createMergeHeadInheritanceChecker(workspaceCanonical, unmergedSet, diagnostics) {
  const mergeHeadOids = loadTreeOids(workspaceCanonical, 'MERGE_HEAD');
  const indexOids = loadIndexStage0Oids(workspaceCanonical);
  let unstagedDirty = null;
  try {
    const diffOut = runGit(workspaceCanonical, ['diff', '--name-only', '-z', '--no-renames']);
    unstagedDirty = new Set(parseNullPathList(diffOut));
  } catch {
    unstagedDirty = null;
  }

  if (mergeHeadOids === null || indexOids === null || unstagedDirty === null) {
    diagnostics.push('Could not batch-inspect MERGE_HEAD and index state.');
    return { failed: true, isInherited: () => false };
  }

  const cache = new Map();
  const isInherited = (relPath) => {
    const cached = cache.get(relPath);
    if (cached !== undefined) return cached;

    let result = false;
    if (!unmergedSet.has(relPath) && !unstagedDirty.has(relPath)) {
      const indexOid = indexOids.get(relPath) ?? null;
      const mergeOid = mergeHeadOids.get(relPath) ?? null;
      const fullPath = join(workspaceCanonical, relPath);
      try {
        const st = lstatSync(fullPath);
        if (st.isFile()) {
          const real = realpathSync(fullPath);
          result = isStrictlyInside(workspaceCanonical, real) && indexOid !== null && indexOid === mergeOid;
        }
      } catch (error) {
        if (error && error.code === 'ENOENT') {
          result = indexOid === null && mergeOid === null;
        }
      }
    }

    cache.set(relPath, result);
    return result;
  };

  return { failed: false, isInherited };
}

function isSafeNullHooksPath(value) {
  const trimmed = value.trim();
  if (process.platform === 'win32') {
    return trimmed.toLowerCase() === 'nul' || trimmed === '/dev/null';
  }
  return trimmed === '/dev/null';
}

function inspectProtectedGitMetadata(workspaceCanonical, gitDir, gitCommonDir, expectedConfigSha256, diagnostics) {
  const forbidden = new Set();
  let inspectionFailed = false;

  // Reject any private worktree-specific config (which Git loads when extensions.worktreeConfig=true,
  // bypassing a matching common config SHA-256 baseline).
  const worktreeConfigCandidates = new Set([join(gitDir, 'config.worktree'), join(gitCommonDir, 'config.worktree')]);
  for (const wtConfigPath of worktreeConfigCandidates) {
    try {
      lstatSync(wtConfigPath);
      forbidden.add('.git/config.worktree');
      diagnostics.push('Worktree-specific git configuration (.git/config.worktree) is forbidden.');
    } catch (error) {
      if (!error || error.code !== 'ENOENT') {
        inspectionFailed = true;
        forbidden.add('.git/config.worktree');
        diagnostics.push('Could not inspect .git/config.worktree.');
      }
    }
  }

  const configPath = join(gitCommonDir, 'config');
  let configBytes = null;
  try {
    configBytes = readFileSync(configPath);
  } catch {
    inspectionFailed = true;
    forbidden.add('.git/config');
    diagnostics.push('Could not read .git/config.');
  }

  if (configBytes !== null) {
    if (expectedConfigSha256 !== null) {
      const actualHash = createHash('sha256').update(configBytes).digest('hex');
      if (actualHash !== expectedConfigSha256) {
        forbidden.add('.git/config');
        diagnostics.push('.git/config differs from pre-turn baseline SHA-256.');
      }
    } else {
      let configList;
      try {
        configList = execFileSync('git', ['config', '--file', configPath, '--list', '-z'], {
          cwd: workspaceCanonical,
          env: activeGitEnv,
          encoding: 'utf8',
          stdio: ['ignore', 'pipe', 'pipe'],
          maxBuffer: 4 * 1024 * 1024,
        });
      } catch {
        inspectionFailed = true;
        forbidden.add('.git/config');
        diagnostics.push('Could not inspect local git configuration.');
        configList = null;
      }

      if (configList !== null) {
        for (const entry of configList.split('\0')) {
          if (!entry) continue;
          const nlIdx = entry.indexOf('\n');
          const key = (nlIdx === -1 ? entry : entry.slice(0, nlIdx)).toLowerCase();
          const val = nlIdx === -1 ? '' : entry.slice(nlIdx + 1);
          if (key === 'core.hookspath') {
            if (!isSafeNullHooksPath(val)) {
              forbidden.add('.git/config');
              diagnostics.push('Protected git config core.hooksPath is set to an unsafe value.');
            }
          } else if (key === 'submodule.recurse') {
            if (val.trim().toLowerCase() !== 'false') {
              forbidden.add('.git/config');
              diagnostics.push('Protected git config submodule.recurse must be false.');
            }
          } else if (
            DANGEROUS_LOCAL_CONFIG_KEYS.has(key) ||
            DANGEROUS_LOCAL_CONFIG_PREFIXES.some((prefix) => key.startsWith(prefix))
          ) {
            forbidden.add('.git/config');
            diagnostics.push(`Protected local git config key is forbidden: ${key}.`);
          }
        }
      }
    }
  }

  const hooksDir = join(gitCommonDir, 'hooks');
  let hooksStat = null;
  try {
    hooksStat = lstatSync(hooksDir);
  } catch (error) {
    if (!error || error.code !== 'ENOENT') {
      inspectionFailed = true;
      forbidden.add('.git/hooks');
      diagnostics.push('Could not inspect .git/hooks.');
    }
  }

  if (hooksStat !== null) {
    if (hooksStat.isSymbolicLink() || !hooksStat.isDirectory()) {
      inspectionFailed = true;
      forbidden.add('.git/hooks');
      diagnostics.push('.git/hooks is not a regular directory.');
    } else {
      try {
        for (const entry of readdirSync(hooksDir)) {
          if (!entry.endsWith('.sample')) {
            forbidden.add(`.git/hooks/${entry}`);
          }
        }
      } catch {
        inspectionFailed = true;
        forbidden.add('.git/hooks');
        diagnostics.push('Could not list .git/hooks.');
      }
    }
  }

  return { forbidden: [...forbidden].sort(), inspectionFailed };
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
        mode: { type: 'string' },
        'expected-head': { type: 'string' },
        'expected-base': { type: 'string' },
        'base-ref': { type: 'string' },
        'pre-sync-head': { type: 'string' },
        'git-config-sha256': { type: 'string' },
      },
    }));
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Invalid arguments.';
    failUsage(detail);
  }

  const mode = values.mode === undefined ? 'clean' : values.mode.trim();
  if (mode !== 'clean' && mode !== 'active-merge') {
    failUsage(`Invalid --mode "${values.mode}". Expected "clean" or "active-merge".`);
  }

  const workspaceRaw = values.workspace?.trim();
  if (!workspaceRaw) {
    failUsage('Missing required option: --workspace <dir>.', mode);
  }

  let expectedHead = null;
  if (values['expected-head'] !== undefined) {
    const trimmed = values['expected-head'].trim();
    if (!SHA_PATTERN.test(trimmed)) {
      failUsage('Invalid --expected-head SHA. Expected a full 40- or 64-character hex commit OID.', mode);
    }
    expectedHead = trimmed.toLowerCase();
  }

  let expectedBase = null;
  if (values['expected-base'] !== undefined) {
    const trimmed = values['expected-base'].trim();
    if (!SHA_PATTERN.test(trimmed)) {
      failUsage('Invalid --expected-base SHA. Expected a full 40- or 64-character hex commit OID.', mode);
    }
    expectedBase = trimmed.toLowerCase();
  }

  let baseRef = null;
  if (values['base-ref'] !== undefined) {
    const trimmed = values['base-ref'].trim();
    if (!trimmed || trimmed.startsWith('-') || /[\s\0]/.test(trimmed)) {
      failUsage('Invalid --base-ref value.', mode);
    }
    baseRef = trimmed;
  }

  let preSyncHead = null;
  if (values['pre-sync-head'] !== undefined) {
    const trimmed = values['pre-sync-head'].trim();
    if (!SHA_PATTERN.test(trimmed)) {
      failUsage('Invalid --pre-sync-head SHA. Expected a full 40- or 64-character hex commit OID.', mode);
    }
    preSyncHead = trimmed.toLowerCase();
  }

  let expectedConfigSha256 = null;
  if (values['git-config-sha256'] !== undefined) {
    const trimmedHash = values['git-config-sha256'].trim();
    if (!CONFIG_SHA256_PATTERN.test(trimmedHash)) {
      failUsage('Invalid --git-config-sha256 value. Expected a 64-character hex SHA-256 digest.', mode);
    }
    expectedConfigSha256 = trimmedHash.toLowerCase();
  }

  return {
    workspacePath: resolve(cwd, workspaceRaw),
    mode,
    expectedHead,
    expectedBase,
    baseRef,
    preSyncHead,
    expectedConfigSha256,
  };
}

function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const { workspacePath, mode, expectedHead, expectedBase, baseRef, preSyncHead, expectedConfigSha256 } = parseCli(argv, cwd);
  const diagnostics = [];

  let workspaceCanonical;
  try {
    const st = statSync(workspacePath);
    if (!st.isDirectory()) {
      emit(emptyPayload(mode, ['Workspace path is not a directory.']), 1);
    }
    workspaceCanonical = realpathSync(workspacePath);
  } catch {
    emit(emptyPayload(mode, ['Workspace directory does not exist or cannot be accessed.']), 1);
  }

  let gitDir;
  let gitCommonDir;
  let headSha = null;
  let baseSha = null;
  let baseRefUnresolved = false;

  // Fast path: resolve --git-dir, --git-common-dir, HEAD, and optional --base-ref in one git invocation.
  const revParseArgs = ['rev-parse', '--git-dir', '--git-common-dir', 'HEAD'];
  if (baseRef !== null) {
    revParseArgs.push(`${baseRef}^{commit}`);
  }
  let fastRevParsed = false;
  try {
    const lines = runGit(workspaceCanonical, revParseArgs).trim().split(/\r?\n/);
    if (lines.length === revParseArgs.length - 1) {
      gitDir = resolve(workspaceCanonical, lines[0]);
      gitCommonDir = resolve(workspaceCanonical, lines[1]);
      headSha = lines[2].toLowerCase();
      if (baseRef !== null) {
        baseSha = lines[3].toLowerCase();
      }
      fastRevParsed = true;
    }
  } catch {
    fastRevParsed = false;
  }

  if (!fastRevParsed) {
    try {
      const dirs = runGit(workspaceCanonical, ['rev-parse', '--git-dir', '--git-common-dir']).trim().split(/\r?\n/);
      gitDir = resolve(workspaceCanonical, dirs[0]);
      gitCommonDir = resolve(workspaceCanonical, dirs[1] ?? dirs[0]);
    } catch {
      emit(emptyPayload(mode, ['Workspace is not a readable git repository.']), 1);
    }

    try {
      headSha = runGit(workspaceCanonical, ['rev-parse', 'HEAD']).trim().toLowerCase();
    } catch {
      diagnostics.push('Could not resolve HEAD commit.');
    }

    if (baseRef !== null) {
      try {
        baseSha = runGit(workspaceCanonical, ['rev-parse', `${baseRef}^{commit}`]).trim().toLowerCase();
      } catch {
        baseRefUnresolved = true;
        diagnostics.push(`Could not resolve --base-ref "${baseRef}".`);
      }
    }
  }

  let inspectionFailed = false;
  // Inspect protected git metadata (common config/hooks + private config.worktree) BEFORE git diff / status / hash-object
  // so tampered clean/process filters cannot execute.
  const gitMetaCheck = inspectProtectedGitMetadata(
    workspaceCanonical,
    gitDir,
    gitCommonDir,
    expectedConfigSha256,
    diagnostics,
  );
  if (gitMetaCheck.inspectionFailed || gitMetaCheck.forbidden.length > 0) {
    for (const forbidden of gitMetaCheck.forbidden) {
      diagnostics.push(`Forbidden path modified: ${forbidden}`);
    }
    emit(
      {
        ...emptyPayload(mode, diagnostics),
        headSha,
        baseSha,
        forbiddenPaths: gitMetaCheck.forbidden,
      },
      1,
    );
  }

  const hasMergeHead = existsSync(join(gitDir, 'MERGE_HEAD'));
  const hasRebaseHead =
    existsSync(join(gitDir, 'REBASE_HEAD')) ||
    existsSync(join(gitDir, 'rebase-merge')) ||
    existsSync(join(gitDir, 'rebase-apply'));
  const mergeInProgress = hasMergeHead || hasRebaseHead;

  let mergeHeadSha = null;
  if (hasMergeHead) {
    try {
      mergeHeadSha = runGit(workspaceCanonical, ['rev-parse', 'MERGE_HEAD']).trim().toLowerCase();
    } catch {
      diagnostics.push('Could not resolve MERGE_HEAD.');
    }
  }

  if (baseRef === null && mergeHeadSha !== null) {
    baseSha = mergeHeadSha;
  }

  const headMoved = expectedHead !== null && (headSha === null || headSha !== expectedHead);
  if (headMoved) {
    diagnostics.push(`HEAD moved: expected ${expectedHead}, actual ${headSha ?? 'none'}.`);
  }

  const baseRefMoved = expectedBase !== null && (baseSha === null || baseSha !== expectedBase);
  const mergeParentMismatch =
    mode === 'active-merge' &&
    hasMergeHead &&
    expectedBase !== null &&
    (mergeHeadSha === null || mergeHeadSha !== expectedBase);
  const baseMoved = baseRefMoved || mergeParentMismatch;
  if (baseRefMoved) {
    diagnostics.push(`Base moved: expected ${expectedBase}, actual ${baseSha ?? 'none'}.`);
  }
  if (mergeParentMismatch) {
    diagnostics.push(`MERGE_HEAD mismatch: expected ${expectedBase}, actual ${mergeHeadSha ?? 'none'}.`);
  }

  let unmergedFiles = [];
  try {
    const unmergedOut = runGit(workspaceCanonical, ['diff', '--name-only', '--diff-filter=U', '-z']);
    unmergedFiles = [...new Set(parseNullPathList(unmergedOut))].sort();
  } catch {
    inspectionFailed = true;
    diagnostics.push('Could not query unmerged index entries.');
  }
  const unmergedSet = new Set(unmergedFiles);

  let dirtyFiles = [];
  let statusByPath = new Map();
  try {
    const statusOut = runGit(workspaceCanonical, ['status', '--porcelain=v1', '-z', '-uall']);
    ({ dirtyFiles, statusByPath } = parseStatusPorcelainZ(statusOut));
  } catch {
    inspectionFailed = true;
    diagnostics.push('Could not query git working tree status.');
  }

  const mergeInheritance =
    mode === 'active-merge' && hasMergeHead && dirtyFiles.length > 0
      ? createMergeHeadInheritanceChecker(workspaceCanonical, unmergedSet, diagnostics)
      : { failed: false, isInherited: () => false };
  if (mergeInheritance.failed) {
    inspectionFailed = true;
  }

  const candidateSet = new Set(unmergedFiles);
  for (const relPath of dirtyFiles) {
    if (
      mode === 'active-merge' &&
      hasMergeHead &&
      !unmergedSet.has(relPath) &&
      mergeInheritance.isInherited(relPath)
    ) {
      // Exclude files inherited cleanly and unchanged from MERGE_HEAD (e.g. base-branch fixtures).
      continue;
    }
    candidateSet.add(relPath);
  }
  const committedDiffSet = new Set();
  const hasSecondParent = mode === 'clean' && headSha !== null && readGitObjectOid(workspaceCanonical, 'HEAD^2') !== null;
  if (mode === 'clean' && headSha !== null) {
    if (baseSha !== null && baseSha !== headSha) {
      try {
        const diffOut = runGit(workspaceCanonical, ['diff', '--name-only', '-z', '--no-renames', baseSha, headSha]);
        for (const p of parseNullPathList(diffOut)) {
          committedDiffSet.add(p);
        }
      } catch {
        inspectionFailed = true;
        diagnostics.push('Could not diff committed synchronization changes for conflict marker scan.');
      }
    }
    if (preSyncHead !== null && preSyncHead !== headSha) {
      try {
        const diffOut = runGit(workspaceCanonical, ['diff', '--name-only', '-z', '--no-renames', preSyncHead, headSha]);
        for (const p of parseNullPathList(diffOut)) {
          committedDiffSet.add(p);
        }
      } catch {
        inspectionFailed = true;
        diagnostics.push('Could not diff committed changes against --pre-sync-head.');
      }
    }
    if (hasSecondParent) {
      try {
        const diffOut = runGit(workspaceCanonical, ['diff', '--name-only', '-z', '--no-renames', 'HEAD^1', 'HEAD']);
        for (const p of parseNullPathList(diffOut)) {
          committedDiffSet.add(p);
        }
      } catch {
        inspectionFailed = true;
        diagnostics.push('Could not diff merge commit changes for conflict marker scan.');
      }
    }
  }

  // Only verified base/pre-sync commits (never arbitrary merge parents HEAD^1 / HEAD^2) are trusted baselines.
  // Batch tree OID loading once per ref so large syncs never spawn per-file Git processes.
  const verifiedBaselineRefs = [...new Set([
    ...(baseSha !== null ? [baseSha] : []),
    ...(preSyncHead !== null ? [preSyncHead] : []),
  ])];
  let headTreeOids = null;
  const baselineTreeMaps = [];
  if (mode === 'clean' && headSha !== null && committedDiffSet.size > 0) {
    headTreeOids = loadTreeOids(workspaceCanonical, 'HEAD');
    if (headTreeOids === null) {
      inspectionFailed = true;
      diagnostics.push('Could not read HEAD tree for committed synchronization check.');
    }
    for (const ref of verifiedBaselineRefs) {
      const refMap = loadTreeOids(workspaceCanonical, ref);
      if (refMap === null) {
        inspectionFailed = true;
        diagnostics.push(`Could not read baseline tree "${ref}" for committed synchronization check.`);
      } else {
        baselineTreeMaps.push(refMap);
      }
    }
  }

  if (mode === 'clean' && headSha !== null && headTreeOids !== null) {
    for (const p of committedDiffSet) {
      const headOid = headTreeOids.get(p) ?? null;
      const unchangedFromVerifiedBaseline =
        headOid !== null &&
        baselineTreeMaps.some((refMap) => (refMap.get(p) ?? null) === headOid);
      if (!unchangedFromVerifiedBaseline) {
        candidateSet.add(p);
      }
    }
  }

  const conflictScan = scanFilesForConflictMarkers(workspaceCanonical, [...candidateSet], diagnostics);
  const conflictMarkers = conflictScan.markers;
  if (conflictScan.failed) {
    inspectionFailed = true;
  }

  const forbiddenSet = new Set(gitMetaCheck.forbidden);
  for (const relPath of dirtyFiles) {
    if (isGitMetadataPath(relPath)) {
      forbiddenSet.add(relPath);
    } else if (isWorkflowPath(relPath)) {
      const allowed =
        mode === 'active-merge' &&
        hasMergeHead &&
        mergeInheritance.isInherited(relPath);
      if (!allowed) {
        forbiddenSet.add(relPath);
      }
    }
  }
  if (mode === 'clean' && headSha !== null && headTreeOids !== null) {
    for (const relPath of committedDiffSet) {
      if (isGitMetadataPath(relPath)) {
        forbiddenSet.add(relPath);
      } else if (isWorkflowPath(relPath)) {
        const headOid = headTreeOids.get(relPath) ?? null;
        const matchesTrustedBaseline = baselineTreeMaps.some(
          (refMap) => (refMap.get(relPath) ?? null) === headOid,
        );
        if (!matchesTrustedBaseline) {
          forbiddenSet.add(relPath);
        }
      }
    }
  }
  const forbiddenPaths = [...forbiddenSet].sort();

  const markerlessUnmerged =
    mode === 'active-merge'
      ? unmergedFiles.filter((relPath) =>
          isMarkerlessUnmergedConflict(workspaceCanonical, relPath, statusByPath.get(relPath)),
        )
      : [];

  if (mode === 'clean' && unmergedFiles.length > 0) {
    diagnostics.push(`Unmerged files present: ${unmergedFiles.join(', ')}.`);
  }
  if (markerlessUnmerged.length > 0) {
    diagnostics.push(
      `Markerless conflict(s) require explicit staging (git add / git rm): ${markerlessUnmerged.join(', ')}.`,
    );
  }
  if (conflictMarkers.length > 0) {
    const markerFiles = [...new Set(conflictMarkers.map((entry) => entry.path))];
    diagnostics.push(`Conflict markers found in: ${markerFiles.join(', ')}.`);
  }
  for (const forbidden of forbiddenPaths) {
    diagnostics.push(`Forbidden path modified: ${forbidden}`);
  }
  if (mode === 'clean') {
    if (mergeInProgress) {
      diagnostics.push('Merge or rebase is in progress in clean mode.');
    }
    if (dirtyFiles.length > 0) {
      diagnostics.push(`Working tree has ${dirtyFiles.length} dirty file(s) in clean mode.`);
    }
  } else {
    if (!hasMergeHead) {
      diagnostics.push('No active merge in progress (MERGE_HEAD is missing) in active-merge mode.');
    }
    if (hasRebaseHead) {
      diagnostics.push('Rebase is in progress in active-merge mode.');
    }
  }

  const modeStateOk =
    mode === 'active-merge'
      ? hasMergeHead && !hasRebaseHead && markerlessUnmerged.length === 0
      : !mergeInProgress && dirtyFiles.length === 0 && unmergedFiles.length === 0;

  const ok =
    !inspectionFailed &&
    headSha !== null &&
    !baseRefUnresolved &&
    !headMoved &&
    !baseMoved &&
    conflictMarkers.length === 0 &&
    forbiddenPaths.length === 0 &&
    modeStateOk;

  emit(
    {
      ok,
      mode,
      headSha,
      baseSha,
      headMoved,
      baseMoved,
      mergeInProgress,
      unmergedFiles,
      conflictMarkers,
      forbiddenPaths,
      dirtyFiles,
      diagnostics,
    },
    ok ? 0 : 1,
  );
}

export function runCli(argv, options = {}) {
  const cwd = options.cwd ?? process.cwd();
  const prevEnv = activeGitEnv;
  activeGitEnv = options.env ? buildGitEnv(options.env) : ISOLATED_GIT_ENV;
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
  } finally {
    activeGitEnv = prevEnv;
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
