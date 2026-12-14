#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { parseArgs } from 'node:util';

const NULL_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';
const VISUAL_EVIDENCE_PREFIX = '.software-factory/visual-evidence';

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

function failUsage(message) {
  emit(
    {
      ok: false,
      changedFiles: [],
      untrackedFiles: [],
      forbiddenPaths: [],
      outsideTargetPaths: [],
      escapingSymlinks: [],
      emptyDiff: true,
      diagnostics: [message],
    },
    2,
  );
}

function normalizeRelPath(raw) {
  let normalized = raw.replace(/\\/g, '/');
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

function isVisualEvidenceStagingPath(relPath) {
  return relPath === VISUAL_EVIDENCE_PREFIX || relPath.startsWith(`${VISUAL_EVIDENCE_PREFIX}/`);
}

function isForbiddenPath(relPath) {
  const lower = relPath.toLowerCase();
  return (
    lower === '.git' ||
    lower.startsWith('.git/') ||
    lower === '.github/workflows' ||
    lower.startsWith('.github/workflows/')
  );
}

function parseTargetPaths(raw) {
  if (raw === undefined) return [];
  const trimmed = raw.trim();
  if (!trimmed) return [];

  if (trimmed.startsWith('[')) {
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      failUsage('Invalid --target-paths JSON array.');
    }
    if (!Array.isArray(parsed) || !parsed.every((entry) => typeof entry === 'string')) {
      failUsage('--target-paths JSON value must be an array of strings.');
    }
    return parsed.map((entry) => normalizeRelPath(entry.trim())).filter(Boolean);
  }

  return trimmed
    .split(',')
    .map((entry) => normalizeRelPath(entry.trim()))
    .filter(Boolean);
}

function globToRegExp(pattern) {
  let regex = '^';
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i];
    if (ch === '*') {
      if (pattern[i + 1] === '*') {
        if (pattern[i + 2] === '/') {
          regex += '(?:.*/)?';
          i += 2;
        } else {
          regex += '.*';
          i += 1;
        }
      } else {
        regex += '[^/]*';
      }
    } else if (ch === '?') {
      regex += '[^/]';
    } else {
      regex += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
  }
  regex += '$';
  return new RegExp(regex);
}

function buildTargetMatcher(targets) {
  const matchers = targets.map((target) => {
    if (target.includes('*') || target.includes('?')) {
      const re = globToRegExp(target);
      return (filePath) => re.test(filePath);
    }
    return (filePath) => filePath === target || filePath.startsWith(`${target}/`);
  });
  return (filePath) => matchers.some((fn) => fn(filePath));
}

function runGit(cwd, args) {
  return execFileSync('git', ['-c', `core.hooksPath=${NULL_HOOKS_PATH}`, '-c', 'core.quotepath=false', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    maxBuffer: 32 * 1024 * 1024,
  });
}

function parseStatusPorcelainZ(output) {
  const changed = new Set();
  const untracked = new Set();
  const tokens = output.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token.length < 4) continue;
    const x = token[0];
    const y = token[1];
    const path1 = normalizeRelPath(token.slice(3));
    if (!path1) continue;
    if (x === '?' && y === '?') {
      untracked.add(path1);
    } else if (x === '!' && y === '!') {
      continue;
    } else {
      changed.add(path1);
      if (x === 'R' || y === 'R' || x === 'C' || y === 'C') {
        i += 1;
        const orig = tokens[i] ? normalizeRelPath(tokens[i]) : '';
        if (orig) changed.add(orig);
      }
    }
  }
  return { changed, untracked };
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

function resolveDanglingTarget(workspaceCanonical, linkPath) {
  try {
    const target = readlinkSync(linkPath);
    const candidate = isAbsolute(target) ? resolve(target) : resolve(dirname(linkPath), target);
    return !isStrictlyInside(workspaceCanonical, candidate);
  } catch {
    return true;
  }
}

function escapesWorkspace(workspaceCanonical, relPath) {
  const fullPath = join(workspaceCanonical, relPath);
  let st;
  try {
    st = lstatSync(fullPath);
  } catch (error) {
    if (error && error.code === 'ENOENT') return false;
    return true;
  }

  if (st.isSymbolicLink()) {
    try {
      const real = realpathSync(fullPath);
      return !isStrictlyInside(workspaceCanonical, real);
    } catch {
      return resolveDanglingTarget(workspaceCanonical, fullPath);
    }
  }

  try {
    const real = realpathSync(fullPath);
    return !isStrictlyInside(workspaceCanonical, real);
  } catch {
    return true;
  }
}

function parseCli(argv) {
  let values;
  try {
    ({ values } = parseArgs({
      args: argv,
      strict: true,
      allowPositionals: false,
      options: {
        workspace: { type: 'string' },
        base: { type: 'string' },
        'target-paths': { type: 'string' },
      },
    }));
  } catch (error) {
    const detail = error instanceof Error ? error.message : 'Invalid arguments.';
    failUsage(detail);
  }

  const workspaceRaw = values.workspace?.trim();
  if (!workspaceRaw) {
    failUsage('Missing required option: --workspace <dir>.');
  }

  let baseRef = null;
  if (values.base !== undefined) {
    const trimmedBase = values.base.trim();
    if (!trimmedBase || trimmedBase.startsWith('-') || /[\s\0]/.test(trimmedBase)) {
      failUsage('Invalid --base ref.');
    }
    baseRef = trimmedBase;
  }

  const targetPaths = parseTargetPaths(values['target-paths']);
  return { workspacePath: resolve(workspaceRaw), baseRef, targetPaths };
}

function main() {
  const { workspacePath, baseRef, targetPaths } = parseCli(process.argv.slice(2));
  const diagnostics = [];

  let workspaceCanonical;
  try {
    const st = statSync(workspacePath);
    if (!st.isDirectory()) {
      emit(
        {
          ok: false,
          changedFiles: [],
          untrackedFiles: [],
          forbiddenPaths: [],
          outsideTargetPaths: [],
          escapingSymlinks: [],
          emptyDiff: true,
          diagnostics: ['Workspace path is not a directory.'],
        },
        1,
      );
    }
    workspaceCanonical = realpathSync(workspacePath);
  } catch {
    emit(
      {
        ok: false,
        changedFiles: [],
        untrackedFiles: [],
        forbiddenPaths: [],
        outsideTargetPaths: [],
        escapingSymlinks: [],
        emptyDiff: true,
        diagnostics: ['Workspace directory does not exist or cannot be accessed.'],
      },
      1,
    );
  }

  let statusOutput;
  try {
    statusOutput = runGit(workspaceCanonical, ['status', '--porcelain', '-z', '-uall']);
  } catch {
    emit(
      {
        ok: false,
        changedFiles: [],
        untrackedFiles: [],
        forbiddenPaths: [],
        outsideTargetPaths: [],
        escapingSymlinks: [],
        emptyDiff: true,
        diagnostics: ['Workspace is not a readable git repository.'],
      },
      1,
    );
  }

  const { changed, untracked } = parseStatusPorcelainZ(statusOutput);

  const diffRef = baseRef ?? 'HEAD';
  try {
    const diffOutput = runGit(workspaceCanonical, ['diff', '--name-only', '-z', '--no-renames', diffRef]);
    for (const filePath of parseNullPathList(diffOutput)) {
      changed.add(filePath);
    }
  } catch {
    if (baseRef !== null) {
      emit(
        {
          ok: false,
          changedFiles: [],
          untrackedFiles: [],
          forbiddenPaths: [],
          outsideTargetPaths: [],
          escapingSymlinks: [],
          emptyDiff: true,
          diagnostics: [`Failed to diff against base ref "${baseRef}".`],
        },
        1,
      );
    }
    // Unborn HEAD fallback when --base was not provided.
    try {
      for (const filePath of parseNullPathList(
        runGit(workspaceCanonical, ['diff', '--name-only', '-z', '--no-renames', '--cached']),
      )) {
        changed.add(filePath);
      }
      for (const filePath of parseNullPathList(
        runGit(workspaceCanonical, ['diff', '--name-only', '-z', '--no-renames']),
      )) {
        changed.add(filePath);
      }
    } catch {
      diagnostics.push('Could not compute git diff against HEAD.');
    }
  }

  for (const filePath of changed) {
    untracked.delete(filePath);
  }

  const allRawPaths = new Set([...changed, ...untracked]);
  const escapingSymlinks = [];
  for (const relPath of [...allRawPaths].sort()) {
    if (escapesWorkspace(workspaceCanonical, relPath)) {
      escapingSymlinks.push(relPath);
      diagnostics.push(`Symlink or path escapes workspace root: ${relPath}`);
    }
  }

  const changedFiles = [...changed].filter((p) => !isVisualEvidenceStagingPath(p)).sort();
  const untrackedFiles = [...untracked].filter((p) => !isVisualEvidenceStagingPath(p)).sort();
  const evaluatedPaths = [...new Set([...changedFiles, ...untrackedFiles])].sort();

  const forbiddenPaths = evaluatedPaths.filter((p) => isForbiddenPath(p));
  for (const forbidden of forbiddenPaths) {
    diagnostics.push(`Forbidden path modified: ${forbidden}`);
  }

  const outsideTargetPaths = [];
  if (targetPaths.length > 0) {
    const matchesTarget = buildTargetMatcher(targetPaths);
    for (const filePath of evaluatedPaths) {
      if (!matchesTarget(filePath)) {
        outsideTargetPaths.push(filePath);
        diagnostics.push(`Warning: path outside targetPaths: ${filePath}`);
      }
    }
  }

  const emptyDiff = changedFiles.length === 0 && untrackedFiles.length === 0;
  if (emptyDiff) {
    diagnostics.push('No changed or untracked files found in workspace.');
  }

  const ok = !emptyDiff && forbiddenPaths.length === 0 && escapingSymlinks.length === 0;
  emit(
    {
      ok,
      changedFiles,
      untrackedFiles,
      forbiddenPaths,
      outsideTargetPaths,
      escapingSymlinks,
      emptyDiff,
      diagnostics,
    },
    ok ? 0 : 1,
  );
}

try {
  main();
} catch (error) {
  if (error instanceof CliExit) {
    process.stdout.write(`${JSON.stringify(error.payload, null, 2)}\n`, () => {
      process.exit(error.exitCode);
    });
  } else {
    throw error;
  }
}
