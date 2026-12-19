#!/usr/bin/env node
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync, statSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const NULL_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';
const VISUAL_EVIDENCE_PREFIX = '.software-factory/visual-evidence';
const CONFIG_SHA256_PATTERN = /^[0-9a-fA-F]{64}$/;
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
  let normalized = process.platform === 'win32' ? raw.replace(/\\/g, '/') : raw;
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  while (normalized.length > 1 && normalized.endsWith('/')) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

function normalizeTargetPath(raw) {
  return normalizeRelPath(raw.replace(/\\/g, '/'));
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
    return parsed.map((entry) => normalizeTargetPath(entry.trim())).filter(Boolean);
  }

  return trimmed
    .split(',')
    .map((entry) => normalizeTargetPath(entry.trim()))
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

function resolveCanonicalEvenIfMissing(targetPath, depth = 0) {
  if (depth > 40) return null;
  let current = resolve(targetPath);
  const missingTail = [];
  while (true) {
    let st;
    try {
      st = lstatSync(current);
    } catch (error) {
      if (!error || error.code !== 'ENOENT') return null;
      const parent = dirname(current);
      if (parent === current) return null;
      missingTail.unshift(basename(current));
      current = parent;
      continue;
    }

    if (st.isSymbolicLink()) {
      let real = null;
      try {
        real = realpathSync(current);
      } catch {
        // Dangling symlink in ancestor or target chain: resolve its target recursively.
        let linkTarget;
        try {
          linkTarget = readlinkSync(current);
        } catch {
          return null;
        }
        const nextBase = isAbsolute(linkTarget) ? resolve(linkTarget) : resolve(dirname(current), linkTarget);
        real = resolveCanonicalEvenIfMissing(nextBase, depth + 1);
      }
      if (real === null) return null;
      return missingTail.length === 0 ? real : resolve(real, ...missingTail);
    }

    let real;
    try {
      real = realpathSync(current);
    } catch {
      return null;
    }
    return missingTail.length === 0 ? real : resolve(real, ...missingTail);
  }
}

function resolveDanglingTarget(workspaceCanonical, linkPath) {
  const resolved = resolveCanonicalEvenIfMissing(linkPath, 0);
  if (resolved === null) return true;
  return !isStrictlyInside(workspaceCanonical, resolved);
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
        base: { type: 'string' },
        'allow-empty-fix': { type: 'boolean', default: false },
        'target-paths': { type: 'string' },
        'git-config-sha256': { type: 'string' },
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
  if (values['allow-empty-fix'] && !/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(baseRef ?? '')) {
    failUsage('--allow-empty-fix requires --base with the full starting commit SHA.');
  }

  let expectedConfigSha256 = null;
  if (values['git-config-sha256'] !== undefined) {
    const trimmedHash = values['git-config-sha256'].trim();
    if (!CONFIG_SHA256_PATTERN.test(trimmedHash)) {
      failUsage('Invalid --git-config-sha256 value. Expected a 64-character hex SHA-256 digest.');
    }
    expectedConfigSha256 = trimmedHash.toLowerCase();
  }

  const targetPaths = parseTargetPaths(values['target-paths']);
  return {
    workspacePath: resolve(cwd, workspaceRaw), baseRef, targetPaths, expectedConfigSha256,
    allowEmptyFix: values['allow-empty-fix'],
  };
}

function main(argv = process.argv.slice(2), cwd = process.cwd()) {
  const { workspacePath, baseRef, targetPaths, expectedConfigSha256, allowEmptyFix } = parseCli(argv, cwd);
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

  let gitDir;
  let gitCommonDir;
  try {
    const dirs = runGit(workspaceCanonical, ['rev-parse', '--git-dir', '--git-common-dir']).trim().split(/\r?\n/);
    gitDir = resolve(workspaceCanonical, dirs[0]);
    gitCommonDir = resolve(workspaceCanonical, dirs[1] ?? dirs[0]);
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

  // Inspect protected git metadata BEFORE running git status / git diff so tampered filters cannot execute.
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
        ok: false,
        changedFiles: [],
        untrackedFiles: [],
        forbiddenPaths: gitMetaCheck.forbidden,
        outsideTargetPaths: [],
        escapingSymlinks: [],
        emptyDiff: true,
        diagnostics,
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
        forbiddenPaths: gitMetaCheck.forbidden,
        outsideTargetPaths: [],
        escapingSymlinks: [],
        emptyDiff: true,
        diagnostics: [...diagnostics, 'Workspace is not a readable git repository.'],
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
          diagnostics: [`Failed to diff against base ref "${diffRef}".`],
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

  const changedFiles = [...changed].sort();
  // Exempt ONLY untracked visual-evidence staging files; staged or committed evidence files are forbidden.
  const untrackedFiles = [...untracked].filter((p) => !isVisualEvidenceStagingPath(p)).sort();
  const evaluatedPaths = [...new Set([...changedFiles, ...untrackedFiles])].sort();

  const forbiddenPaths = [...new Set([
    ...evaluatedPaths.filter((p) => isForbiddenPath(p)),
    ...changedFiles.filter((p) => isVisualEvidenceStagingPath(p)),
    ...gitMetaCheck.forbidden,
  ])].sort();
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
  if (emptyDiff && !allowEmptyFix) {
    diagnostics.push('No changed or untracked files found in workspace.');
  }

  const ok = !gitMetaCheck.inspectionFailed && (!emptyDiff || allowEmptyFix) &&
    forbiddenPaths.length === 0 && escapingSymlinks.length === 0;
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
