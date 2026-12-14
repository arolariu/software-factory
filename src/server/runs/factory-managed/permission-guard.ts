import { existsSync, lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';

export type GuardPermissionFileEdit = {
  before?: { path?: string; [key: string]: unknown };
  after?: { path?: string; [key: string]: unknown };
  [key: string]: unknown;
};

export type GuardPermissionRequest = {
  kind: string;
  toolCallId?: string;
  managedApprovalRequired?: boolean;
  path?: string;
  fileName?: string;
  resolvedPath?: string;
  fileEdits?: readonly GuardPermissionFileEdit[];
  fullCommandText?: string;
  commands?: readonly { identifier?: string; readOnly?: boolean }[];
  commandSegments?: readonly { fullCommandText?: string; identifier?: string }[];
  possiblePaths?: readonly string[];
  resolvedPaths?: Readonly<Record<string, string | undefined>>;
  resolvedWorkingDirectory?: string;
  requestSandboxBypass?: boolean;
  [key: string]: unknown;
};

// Matches @github/copilot-sdk@1.0.34 PermissionRequestResult accepted by the native permission orchestrator.
export type GuardPermissionResult =
  | { kind: 'approve-once' }
  | { kind: 'reject'; feedback: string }
  | { kind: 'no-result' };

export interface PermissionDecisionEvent {
  kind: string;
  decision: GuardPermissionResult['kind'];
  toolCallId?: string;
  target?: string;
  reason?: string;
}

const APPROVED: GuardPermissionResult = { kind: 'approve-once' };
const NO_RESULT: GuardPermissionResult = { kind: 'no-result' };
const reject = (feedback: string): GuardPermissionResult => ({ kind: 'reject', feedback });
const DENY_SANDBOX_BYPASS = reject('Sandbox bypass requests are not permitted in Factory-managed sessions.');
const DENY_OUTSIDE_WORKSPACE = reject('Path is outside the Factory-managed run workspace.');
const DENY_PROTECTED_PATH = reject('Modifying .git or .github/workflows is not permitted by Software Factory workspace policy.');
const DENY_SHELL_POLICY = reject('Command blocked by Software Factory workspace policy (git push/remote, credential access, and protected paths are owned by Software Factory).');
const DENY_UNSUPPORTED_KIND = reject('External URL, MCP, and non-workspace tool requests are disabled in Factory-managed sessions.');
const MAX_SYMLINK_DEPTH = 40;

const DENIED_SHELL_PATTERNS: readonly RegExp[] = [
  /credential-|\bcredential\.helper\b|\bGIT_ASKPASS\b/i,
  /(?:^|[\s"'=;/\\])\.git(?:[/\\]|$|[\s"';&|])/i,
  /(?:^|[\s"'=;/\\])\.github[/\\]workflows(?:[/\\]|$|[\s"';&|])/i,
];

const GIT_VALUE_FLAGS = new Set([
  '-c',
  '--git-dir',
  '--work-tree',
  '--namespace',
  '--config-env',
  '--super-prefix',
  '--attr-source',
]);

const SHELL_WRAPPERS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
]);

const REDIRECT_TOKENS = new Set(['>', '>>', '>|', '>&', '<>']);

const INPUT_REDIRECT_TOKENS = new Set(['<', '<<', '<<-', '<<<', '<&']);

const ALL_REDIRECT_TOKENS = new Set([...REDIRECT_TOKENS, ...INPUT_REDIRECT_TOKENS]);

const COMMAND_PREFIX_WRAPPERS = new Set(['sudo', 'env', 'command', 'nohup', 'time']);

const PREFIX_WRAPPER_VALUE_FLAGS: Readonly<Record<string, ReadonlySet<string>>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-P', '-a', '--argv0']),
  sudo: new Set([
    '-u',
    '--user',
    '-g',
    '--group',
    '-h',
    '--host',
    '-p',
    '--prompt',
    '-r',
    '--role',
    '-t',
    '--type',
    '-C',
    '-D',
    '--chdir',
    '-R',
    '--chroot',
    '-T',
    '-U',
  ]),
  time: new Set(['-f', '--format', '-o', '--output']),
};

const POWERSHELL_VALUE_FLAGS = new Set([
  '-executionpolicy',
  '-ep',
  '-windowstyle',
  '-w',
  '-inputformat',
  '-if',
  '-outputformat',
  '-of',
  '-workingdirectory',
  '-wd',
  '-configurationname',
  '-config',
  '-custompipename',
  '-settingsfile',
]);

const READ_ONLY_SHELL_COMMANDS = new Set([
  'cat',
  'head',
  'tail',
  'less',
  'more',
  'wc',
  'ls',
  'dir',
  'stat',
  'file',
  'grep',
  'rg',
  'type',
  'get-content',
  'gc',
  'get-childitem',
  'gci',
  'get-item',
  'gi',
  'test-path',
  'select-string',
  'sls',
]);

const SAFE_NODE_FLAGS = new Set([
  '--no-warnings',
  '--experimental-strip-types',
  '--enable-source-maps',
]);

interface AllowedReadRoots {
  canonical: readonly string[];
  normalizedPrefixes: readonly string[];
}

function normalizePathForPrefixMatch(p: string): string {
  const slashed = p.replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? slashed.toLowerCase() : slashed;
}

function canonicalizeAllowedReadRoots(
  roots: readonly string[] | undefined,
  canonicalWorkspaceRoot: string,
): AllowedReadRoots {
  if (!roots || roots.length === 0) {
    return { canonical: [], normalizedPrefixes: [] };
  }
  const seenCanonical = new Set<string>([normalizePathForPrefixMatch(canonicalWorkspaceRoot)]);
  const seenPrefixes = new Set<string>();
  const canonical: string[] = [];
  const normalizedPrefixes: string[] = [];

  for (const root of roots) {
    if (typeof root !== 'string' || root.trim().length === 0 || root.includes('\0')) continue;
    const resolved = resolve(root);
    let real: string;
    try {
      real = realpathSync(resolved);
    } catch {
      continue;
    }
    const canonicalKey = normalizePathForPrefixMatch(real);
    if (seenCanonical.has(canonicalKey)) continue;
    seenCanonical.add(canonicalKey);
    canonical.push(real);

    for (const prefix of [canonicalKey, normalizePathForPrefixMatch(resolved)]) {
      if (!seenPrefixes.has(prefix)) {
        seenPrefixes.add(prefix);
        normalizedPrefixes.push(prefix);
      }
    }
  }

  return { canonical, normalizedPrefixes };
}

function executableName(token: string): string {
  const lastSep = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return (lastSep >= 0 ? token.slice(lastSep + 1) : token).toLowerCase();
}

function normalizedCommandName(token: string): string {
  const name = executableName(token);
  return name.endsWith('.exe') ? name.slice(0, -4) : name;
}

const TOKENIZER_MODES = [false, true] as const;

function tokenizeShellSegments(text: string, literalBackslashInDoubleQuotes = false): string[][] {
  const segments: string[][] = [];
  let currentSegment: string[] = [];
  let currentToken = '';
  let hasToken = false;
  let quote: '"' | "'" | null = null;

  const pushToken = () => {
    if (!hasToken) return;
    currentSegment.push(currentToken);
    currentToken = '';
    hasToken = false;
  };

  const pushSegment = () => {
    pushToken();
    if (currentSegment.length === 0) return;
    segments.push(currentSegment);
    currentSegment = [];
  };

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (quote !== null) {
      if (!literalBackslashInDoubleQuotes && quote === '"' && ch === '\\' && i + 1 < text.length) {
        const next = text[i + 1]!;
        if (next === '"' || next === '\\') {
          currentToken += next;
          i += 1;
          continue;
        }
      }
      if (ch === quote) {
        quote = null;
      } else {
        currentToken += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      hasToken = true;
      continue;
    }
    if (ch === '>') {
      pushToken();
      let op = '>';
      if (i + 1 < text.length) {
        const next = text[i + 1]!;
        if (next === '>' || next === '|' || next === '&') {
          op += next;
          i += 1;
        }
      }
      currentSegment.push(op);
      continue;
    }
    if (ch === '<') {
      pushToken();
      let op = '<';
      if (i + 1 < text.length) {
        const next = text[i + 1]!;
        if (next === '<' || next === '>' || next === '&') {
          op += next;
          i += 1;
          if (op === '<<' && i + 1 < text.length && (text[i + 1] === '<' || text[i + 1] === '-')) {
            op += text[i + 1]!;
            i += 1;
          }
        }
      }
      currentSegment.push(op);
      continue;
    }
    if (ch === ';' || ch === '|' || ch === '&' || ch === '\n' || ch === '\r' || ch === '(' || ch === ')' || ch === '`') {
      pushSegment();
      continue;
    }
    if (/\s/.test(ch)) {
      pushToken();
      continue;
    }
    currentToken += ch;
    hasToken = true;
  }

  pushSegment();
  return segments;
}

function hasDeniedGitCommand(text: string, depth = 0): boolean {
  for (const literalBackslashInDoubleQuotes of TOKENIZER_MODES) {
    for (const segment of tokenizeShellSegments(text, literalBackslashInDoubleQuotes)) {
      for (let i = 0; i < segment.length; i += 1) {
        const exe = executableName(segment[i]!);
        if (exe === 'git' || exe === 'git.exe') {
          let j = i + 1;
          while (j < segment.length && segment[j]!.startsWith('-')) {
            j += GIT_VALUE_FLAGS.has(segment[j]!.toLowerCase()) ? 2 : 1;
          }
          const subcommand = segment[j]?.toLowerCase();
          if (subcommand === 'push' || subcommand === 'remote') return true;
          if (subcommand === 'config') {
            for (let k = j + 1; k < segment.length; k += 1) {
              const arg = segment[k]!.toLowerCase();
              if (arg === '--global' || arg === '--system') return true;
            }
          }
          continue;
        }
        if (depth < 2 && SHELL_WRAPPERS.has(exe)) {
          for (let k = i + 1; k < segment.length; k += 1) {
            if (hasDeniedGitCommand(segment[k]!, depth + 1)) return true;
          }
        }
      }
    }
  }
  return false;
}

function resolveCanonicalTarget(inputPath: unknown, canonicalRoot: string, depth = 0): string | null {
  if (typeof inputPath !== 'string' || depth > MAX_SYMLINK_DEPTH) return null;
  if (inputPath.trim().length === 0 || inputPath.includes('\0')) return null;

  const absolute = resolve(canonicalRoot, inputPath);
  const tail: string[] = [];
  let current = absolute;

  while (true) {
    try {
      const real = realpathSync(current);
      return tail.length === 0 ? real : resolve(real, ...tail.reverse());
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return null;
      // Check dangling symlinks/junctions before walking past the segment so targets escaping the root are caught.
      let linkedTarget: string | null = null;
      try {
        if (lstatSync(current).isSymbolicLink()) {
          linkedTarget = resolve(dirname(current), readlinkSync(current));
        }
      } catch {
        // Segment genuinely does not exist yet; walk up to the deepest existing ancestor.
      }
      if (linkedTarget !== null) {
        const resolvedLink = resolveCanonicalTarget(linkedTarget, canonicalRoot, depth + 1);
        if (resolvedLink === null) return null;
        return tail.length === 0 ? resolvedLink : resolve(resolvedLink, ...tail.reverse());
      }
      const parent = dirname(current);
      if (parent === current) return null;
      tail.push(basename(current));
      current = parent;
    }
  }
}

function relativeSegments(canonicalRoot: string, canonicalTarget: string): string[] | null {
  const rel = relative(canonicalRoot, canonicalTarget);
  if (rel === '') return [];
  if (isAbsolute(rel)) return null;
  const segments = rel.split(/[\\/]+/).filter(Boolean);
  return segments[0] === '..' ? null : segments;
}

function normalizeProtectedSegment(segment: string): string {
  return segment.replace(/[. ]+$/, '').toLowerCase();
}

function isGitPath(segments: readonly string[]): boolean {
  return segments.some((segment) => normalizeProtectedSegment(segment) === '.git');
}

function isWorkflowsPath(segments: readonly string[]): boolean {
  return (
    segments.length >= 2 &&
    normalizeProtectedSegment(segments[0]!) === '.github' &&
    normalizeProtectedSegment(segments[1]!) === 'workflows'
  );
}

function extractFilePaths(request: GuardPermissionRequest): unknown[] | null {
  const paths: unknown[] = [];
  if (request.path !== undefined) paths.push(request.path);
  if (request.fileName !== undefined) paths.push(request.fileName);
  if (request.resolvedPath !== undefined) paths.push(request.resolvedPath);
  if (request.possiblePaths !== undefined) {
    if (!Array.isArray(request.possiblePaths)) return null;
    for (const candidate of request.possiblePaths) {
      paths.push(candidate);
    }
  }
  if (request.fileEdits !== undefined) {
    if (!Array.isArray(request.fileEdits)) return null;
    for (const edit of request.fileEdits) {
      if (edit === null || typeof edit !== 'object') return null;
      const record = edit as Record<string, unknown>;
      let hasSide = false;
      if (record['before'] !== undefined) {
        if (record['before'] === null || typeof record['before'] !== 'object') return null;
        paths.push((record['before'] as Record<string, unknown>)['path']);
        hasSide = true;
      }
      if (record['after'] !== undefined) {
        if (record['after'] === null || typeof record['after'] !== 'object') return null;
        paths.push((record['after'] as Record<string, unknown>)['path']);
        hasSide = true;
      }
      if (!hasSide) return null;
    }
  }
  return paths.length > 0 ? paths : null;
}

function matchAllowedReadRoot(canonicalTarget: string, readRoots: AllowedReadRoots): string[] | null {
  for (const root of readRoots.canonical) {
    const segments = relativeSegments(root, canonicalTarget);
    if (segments !== null) return segments;
  }
  return null;
}

function candidateTargetsReadRoot(raw: string, readRoots: AllowedReadRoots, shellBaseDir: string): boolean {
  if (raw.trim().length === 0 || raw.includes('\0')) return false;
  const lexicalNormalized = normalizePathForPrefixMatch(resolve(shellBaseDir, raw));
  for (const prefix of readRoots.normalizedPrefixes) {
    if (lexicalNormalized === prefix || lexicalNormalized.startsWith(`${prefix}/`)) {
      return true;
    }
  }
  const canonical = resolveCanonicalTarget(raw, shellBaseDir);
  return canonical !== null && matchAllowedReadRoot(canonical, readRoots) !== null;
}

function tokenMentionsReadRootPrefix(token: string, readRoots: AllowedReadRoots): boolean {
  const normalized = process.platform === 'win32'
    ? token.replace(/\\/g, '/').toLowerCase()
    : token.replace(/\\/g, '/');
  for (const prefix of readRoots.normalizedPrefixes) {
    let searchFrom = 0;
    while (searchFrom <= normalized.length - prefix.length) {
      const idx = normalized.indexOf(prefix, searchFrom);
      if (idx === -1) break;
      const after = normalized[idx + prefix.length];
      if (after === undefined || !/[A-Za-z0-9._-]/.test(after)) {
        return true;
      }
      searchFrom = idx + 1;
    }
  }
  return false;
}

function tokenTargetsReadRoot(token: string, readRoots: AllowedReadRoots, shellBaseDir: string): boolean {
  if (candidateTargetsReadRoot(token, readRoots, shellBaseDir)) return true;
  if (tokenMentionsReadRootPrefix(token, readRoots)) return true;
  if (token.startsWith('-')) {
    const sep = token.search(/[=:]/);
    if (sep > 1 && candidateTargetsReadRoot(token.slice(sep + 1), readRoots, shellBaseDir)) {
      return true;
    }
  }
  const providerSep = token.indexOf('::');
  if (providerSep >= 0 && candidateTargetsReadRoot(token.slice(providerSep + 2), readRoots, shellBaseDir)) {
    return true;
  }
  return false;
}

function findCommandIndex(segment: readonly string[]): number {
  let idx = 0;
  while (idx < segment.length) {
    const token = segment[idx]!;
    if (ALL_REDIRECT_TOKENS.has(token)) {
      idx += 2;
      continue;
    }
    if (/^(?:\d+|\*)$/.test(token) && idx + 1 < segment.length && ALL_REDIRECT_TOKENS.has(segment[idx + 1]!)) {
      idx += 3;
      continue;
    }
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      idx += 1;
      continue;
    }
    const wrapperName = normalizedCommandName(token);
    if (COMMAND_PREFIX_WRAPPERS.has(wrapperName)) {
      idx += 1;
      const valueFlags = PREFIX_WRAPPER_VALUE_FLAGS[wrapperName];
      while (idx < segment.length) {
        const opt = segment[idx]!;
        if (opt === '--') {
          idx += 1;
          break;
        }
        if (opt === '-' && wrapperName === 'env') {
          idx += 1;
          continue;
        }
        if (!opt.startsWith('-') || opt === '-') break;
        idx += valueFlags?.has(opt) ? 2 : 1;
      }
      continue;
    }
    return idx;
  }
  return -1;
}

function findShellWrapperTailIndex(segment: readonly string[], cmdIdx: number, wrapperName: string): number {
  let idx = cmdIdx + 1;
  if (wrapperName === 'cmd') {
    while (idx < segment.length) {
      const opt = segment[idx]!;
      const lower = opt.toLowerCase();
      if (lower === '/c' || lower === '/k') return idx + 1;
      if (opt.startsWith('/')) {
        idx += 1;
        continue;
      }
      break;
    }
    return idx;
  }

  if (wrapperName === 'powershell' || wrapperName === 'pwsh') {
    while (idx < segment.length) {
      const opt = segment[idx]!;
      const lower = opt.toLowerCase();
      if (lower === '-command' || lower === '-c' || lower === '--') return idx + 1;
      if (POWERSHELL_VALUE_FLAGS.has(lower)) {
        idx += 2;
        continue;
      }
      if (opt.startsWith('-')) {
        idx += 1;
        continue;
      }
      break;
    }
    return idx;
  }

  while (idx < segment.length) {
    const opt = segment[idx]!;
    if (opt === '--' || opt === '-c' || /^-[a-zA-Z]*c$/.test(opt)) return idx + 1;
    if (opt === '-o' || opt === '+o') {
      idx += 2;
      continue;
    }
    if (opt.startsWith('-') || opt.startsWith('+')) {
      idx += 1;
      continue;
    }
    break;
  }
  return idx;
}

function isBundledHelperScript(token: string, readRoots: AllowedReadRoots, shellBaseDir: string): boolean {
  const canonical = resolveCanonicalTarget(token, shellBaseDir);
  if (canonical === null) return false;
  const segments = matchAllowedReadRoot(canonical, readRoots);
  if (segments === null) return false;
  return (
    segments.length === 4 &&
    segments[0]!.toLowerCase() === 'skills' &&
    segments[2]!.toLowerCase() === 'scripts' &&
    segments[3]!.toLowerCase().endsWith('.mjs')
  );
}

const TRUSTED_POSIX_BIN_PREFIXES = ['/bin/', '/usr/bin/', '/usr/local/bin/'];
const TRUSTED_WIN_BIN_PREFIXES = ['c:/windows/system32/', 'c:/program files/git/usr/bin/'];
const WIN_SHADOW_EXTENSIONS = ['', '.exe', '.cmd', '.bat', '.com', '.ps1'];
const CANONICAL_NODE_EXEC_PATH = (() => {
  try {
    return normalizePathForPrefixMatch(realpathSync(process.execPath));
  } catch {
    return normalizePathForPrefixMatch(resolve(process.execPath));
  }
})();

function hasWorkspaceShadowedExecutable(rawCmd: string, canonicalRoot: string, shellBaseDir: string): boolean {
  const dirs = shellBaseDir === canonicalRoot ? [canonicalRoot] : [shellBaseDir, canonicalRoot];
  const exts = process.platform === 'win32' ? WIN_SHADOW_EXTENSIONS : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, rawCmd.endsWith(ext) ? rawCmd : `${rawCmd}${ext}`);
      if (existsSync(candidate)) return true;
    }
  }
  return false;
}

function isTrustedReadRootExecutable(
  rawCmd: string,
  cmdName: string,
  canonicalRoot: string,
  shellBaseDir: string,
): boolean {
  if (!rawCmd.includes('/') && !rawCmd.includes('\\')) {
    return !hasWorkspaceShadowedExecutable(rawCmd, canonicalRoot, shellBaseDir);
  }
  if (!isAbsolute(rawCmd)) return false;
  const canonical = resolveCanonicalTarget(rawCmd, shellBaseDir);
  if (canonical === null) return false;
  // Never trust an executable located inside the writable workspace.
  if (relativeSegments(canonicalRoot, canonical) !== null) return false;
  const normalized = normalizePathForPrefixMatch(canonical);
  if (cmdName === 'node') {
    return normalized === CANONICAL_NODE_EXEC_PATH;
  }
  const trustedPrefixes = process.platform === 'win32' ? TRUSTED_WIN_BIN_PREFIXES : TRUSTED_POSIX_BIN_PREFIXES;
  return trustedPrefixes.some((prefix) => normalized.startsWith(prefix));
}

function isVerifiedBundledNodeInvocation(
  segment: readonly string[],
  cmdIdx: number,
  canonicalRoot: string,
  readRoots: AllowedReadRoots,
  shellBaseDir: string,
): boolean {
  const rawCmd = segment[cmdIdx]!;
  if (normalizedCommandName(rawCmd) !== 'node') return false;
  if (!isTrustedReadRootExecutable(rawCmd, 'node', canonicalRoot, shellBaseDir)) return false;
  let scriptIdx = -1;
  for (let k = cmdIdx + 1; k < segment.length; k += 1) {
    const token = segment[k]!;
    if (ALL_REDIRECT_TOKENS.has(token)) {
      k += 1;
      continue;
    }
    if (/^(?:\d+|\*)$/.test(token) && k + 1 < segment.length && ALL_REDIRECT_TOKENS.has(segment[k + 1]!)) {
      k += 2;
      continue;
    }
    if (scriptIdx === -1) {
      if (token.startsWith('-')) {
        if (!SAFE_NODE_FLAGS.has(token)) return false;
        continue;
      }
      if (!isBundledHelperScript(token, readRoots, shellBaseDir)) return false;
      scriptIdx = k;
      continue;
    }
    // Helper scripts take workspace paths/flags only; disallow additional args targeting readRoots
    // or containing shell command substitution ($(...) / backticks).
    if (tokenTargetsReadRoot(token, readRoots, shellBaseDir)) return false;
    if (token.includes('$(') || token.includes('`')) return false;
  }
  return scriptIdx !== -1;
}

function hasDisallowedReadRootPrefix(
  segment: readonly string[],
  cmdIdx: number,
  readRoots: AllowedReadRoots,
  shellBaseDir: string,
  allowInputRedirect: boolean,
): boolean {
  for (let i = 0; i < cmdIdx; i += 1) {
    const token = segment[i]!;
    // Reject ALL environment variable assignments (e.g. NODE_OPTIONS=--require=..., PATH=..., LD_PRELOAD=...)
    // before verified read-root helpers or read-only commands.
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) {
      return true;
    }
    if (tokenTargetsReadRoot(token, readRoots, shellBaseDir)) {
      const prev = i > 0 ? segment[i - 1] : undefined;
      if (allowInputRedirect && prev !== undefined && INPUT_REDIRECT_TOKENS.has(prev)) {
        continue;
      }
      return true;
    }
    // Reject env/sudo flags that alter cwd, argv0, or search paths before a read-root command.
    if (token === '-C' || token === '--chdir' || token === '-S' || token === '--split-string' || token === '-P') {
      return true;
    }
  }
  return false;
}

function inspectReadRootSegment(
  segment: readonly string[],
  canonicalRoot: string,
  readRoots: AllowedReadRoots,
  shellBaseDir: string,
  depth: number,
  requireVerified: boolean,
): { disallowed: boolean; referencedReadRoot: boolean } {
  for (let i = 0; i < segment.length; i += 1) {
    if (REDIRECT_TOKENS.has(segment[i]!)) {
      const target = segment[i + 1];
      if (target !== undefined && tokenTargetsReadRoot(target, readRoots, shellBaseDir)) {
        return { disallowed: true, referencedReadRoot: true };
      }
    }
  }

  const referencedReadRoot = segment.some((token) => tokenTargetsReadRoot(token, readRoots, shellBaseDir));
  const cmdIdx = findCommandIndex(segment);
  if (cmdIdx < 0) {
    return { disallowed: referencedReadRoot || requireVerified, referencedReadRoot };
  }

  const rawCmd = segment[cmdIdx]!;
  const rawExe = executableName(rawCmd);
  const cmdName = normalizedCommandName(rawCmd);

  if (SHELL_WRAPPERS.has(rawExe)) {
    if (depth >= 2) {
      return { disallowed: referencedReadRoot || requireVerified, referencedReadRoot };
    }
    const tailIdx = findShellWrapperTailIndex(segment, cmdIdx, cmdName);
    for (let i = 0; i < Math.min(tailIdx, segment.length); i += 1) {
      if (tokenTargetsReadRoot(segment[i]!, readRoots, shellBaseDir)) {
        return { disallowed: true, referencedReadRoot: true };
      }
    }
    if (tailIdx >= segment.length) {
      return { disallowed: referencedReadRoot || requireVerified, referencedReadRoot };
    }
    const checkWrapperPrefixAndExe = (wrapperTouchesReadRoot: boolean): boolean => {
      if (!wrapperTouchesReadRoot && !requireVerified) return false;
      if (!isTrustedReadRootExecutable(rawCmd, cmdName, canonicalRoot, shellBaseDir)) return true;
      return hasDisallowedReadRootPrefix(segment, cmdIdx, readRoots, shellBaseDir, false);
    };
    if (tailIdx === segment.length - 1) {
      const nested = inspectReadRootCommand(
        segment[tailIdx]!,
        canonicalRoot,
        readRoots,
        shellBaseDir,
        depth + 1,
        requireVerified,
      );
      const touches = referencedReadRoot || nested.referencedReadRoot;
      return {
        disallowed: nested.disallowed || checkWrapperPrefixAndExe(touches),
        referencedReadRoot: touches,
      };
    }
    let nestedRef = referencedReadRoot;
    if (/[\s;|&<>]/.test(segment[tailIdx]!)) {
      const nested = inspectReadRootCommand(
        segment[tailIdx]!,
        canonicalRoot,
        readRoots,
        shellBaseDir,
        depth + 1,
        requireVerified,
      );
      if (nested.referencedReadRoot) nestedRef = true;
      if (nested.disallowed) return { disallowed: true, referencedReadRoot: true };
    }
    const tail = inspectReadRootSegment(
      segment.slice(tailIdx),
      canonicalRoot,
      readRoots,
      shellBaseDir,
      depth + 1,
      requireVerified,
    );
    const touches = nestedRef || tail.referencedReadRoot;
    return {
      disallowed: tail.disallowed || checkWrapperPrefixAndExe(touches),
      referencedReadRoot: touches,
    };
  }

  if (!referencedReadRoot && !requireVerified) {
    return { disallowed: false, referencedReadRoot: false };
  }

  const isReadOnly =
    READ_ONLY_SHELL_COMMANDS.has(cmdName) &&
    isTrustedReadRootExecutable(rawCmd, cmdName, canonicalRoot, shellBaseDir);
  const isBundledNode =
    !isReadOnly && isVerifiedBundledNodeInvocation(segment, cmdIdx, canonicalRoot, readRoots, shellBaseDir);
  if (!isReadOnly && !isBundledNode) {
    return { disallowed: true, referencedReadRoot };
  }

  if (hasDisallowedReadRootPrefix(segment, cmdIdx, readRoots, shellBaseDir, isReadOnly)) {
    return { disallowed: true, referencedReadRoot: true };
  }

  return { disallowed: false, referencedReadRoot };
}

function inspectReadRootCommand(
  text: string,
  canonicalRoot: string,
  readRoots: AllowedReadRoots,
  shellBaseDir: string,
  depth = 0,
  requireVerified = false,
): { disallowed: boolean; referencedReadRoot: boolean } {
  if (readRoots.canonical.length === 0) return { disallowed: false, referencedReadRoot: false };
  let referencedReadRoot = false;
  for (const literalBackslashInDoubleQuotes of TOKENIZER_MODES) {
    for (const segment of tokenizeShellSegments(text, literalBackslashInDoubleQuotes)) {
      const result = inspectReadRootSegment(segment, canonicalRoot, readRoots, shellBaseDir, depth, requireVerified);
      if (result.referencedReadRoot) referencedReadRoot = true;
      if (result.disallowed) return { disallowed: true, referencedReadRoot };
    }
  }
  return { disallowed: false, referencedReadRoot };
}

function isAllowedShellPath(
  candidate: unknown,
  canonicalRoot: string,
  readRoots: AllowedReadRoots,
  baseDir = canonicalRoot,
): { allowed: boolean; inReadRoot: boolean } {
  const canonical = resolveCanonicalTarget(candidate, baseDir);
  if (canonical === null) return { allowed: false, inReadRoot: false };
  const workspaceSegments = relativeSegments(canonicalRoot, canonical);
  if (workspaceSegments !== null) {
    return {
      allowed: !isGitPath(workspaceSegments) && !isWorkflowsPath(workspaceSegments),
      inReadRoot: false,
    };
  }
  const readRootSegments = matchAllowedReadRoot(canonical, readRoots);
  return {
    allowed: readRootSegments !== null && !isGitPath(readRootSegments),
    inReadRoot: readRootSegments !== null,
  };
}

function checkFileRequest(
  kind: 'read' | 'write',
  request: GuardPermissionRequest,
  canonicalRoot: string,
  readRoots: AllowedReadRoots,
): GuardPermissionResult {
  const paths = extractFilePaths(request);
  if (paths === null) return DENY_OUTSIDE_WORKSPACE;

  for (const candidate of paths) {
    const canonical = resolveCanonicalTarget(candidate, canonicalRoot);
    if (canonical === null) return DENY_OUTSIDE_WORKSPACE;
    const workspaceSegments = relativeSegments(canonicalRoot, canonical);
    if (workspaceSegments !== null) {
      if (kind === 'write' && workspaceSegments.length === 0) return DENY_OUTSIDE_WORKSPACE;
      if (isGitPath(workspaceSegments)) return DENY_PROTECTED_PATH;
      if (kind === 'write' && isWorkflowsPath(workspaceSegments)) return DENY_PROTECTED_PATH;
      continue;
    }
    if (kind === 'read') {
      const readRootSegments = matchAllowedReadRoot(canonical, readRoots);
      if (readRootSegments !== null) {
        if (isGitPath(readRootSegments)) return DENY_PROTECTED_PATH;
        continue;
      }
    }
    return DENY_OUTSIDE_WORKSPACE;
  }

  return APPROVED;
}

function checkShellRequest(
  request: GuardPermissionRequest,
  canonicalRoot: string,
  readRoots: AllowedReadRoots,
): GuardPermissionResult {
  let shellBaseDir = canonicalRoot;
  if (request.resolvedWorkingDirectory !== undefined) {
    const canonicalCwd = resolveCanonicalTarget(request.resolvedWorkingDirectory, canonicalRoot);
    if (canonicalCwd === null) return DENY_OUTSIDE_WORKSPACE;
    const cwdSegments = relativeSegments(canonicalRoot, canonicalCwd);
    if (cwdSegments === null || isGitPath(cwdSegments) || isWorkflowsPath(cwdSegments)) return DENY_SHELL_POLICY;
    shellBaseDir = canonicalCwd;
  }

  let touchesReadRootInMetadata = false;

  if (request.possiblePaths !== undefined) {
    if (!Array.isArray(request.possiblePaths)) return DENY_SHELL_POLICY;
    for (const candidate of request.possiblePaths) {
      const check = isAllowedShellPath(candidate, canonicalRoot, readRoots, shellBaseDir);
      if (!check.allowed) return DENY_SHELL_POLICY;
      if (check.inReadRoot) touchesReadRootInMetadata = true;
    }
  }

  if (request.resolvedPaths !== undefined) {
    if (request.resolvedPaths === null || typeof request.resolvedPaths !== 'object') return DENY_SHELL_POLICY;
    if (Array.isArray(request.resolvedPaths)) {
      for (const candidate of request.resolvedPaths) {
        const check = isAllowedShellPath(candidate, canonicalRoot, readRoots);
        if (!check.allowed) return DENY_SHELL_POLICY;
        if (check.inReadRoot) touchesReadRootInMetadata = true;
      }
    } else {
      for (const [key, value] of Object.entries(request.resolvedPaths)) {
        const candidate: unknown = value === undefined ? key : value;
        const check = isAllowedShellPath(candidate, canonicalRoot, readRoots);
        if (!check.allowed) return DENY_SHELL_POLICY;
        if (check.inReadRoot) touchesReadRootInMetadata = true;
      }
    }
  }

  const commandTexts: string[] = [];
  if (typeof request.fullCommandText === 'string' && request.fullCommandText.trim().length > 0) {
    commandTexts.push(request.fullCommandText);
  }
  if (Array.isArray(request.commands)) {
    for (const entry of request.commands) {
      if (entry && typeof entry.identifier === 'string' && entry.identifier.trim().length > 0) {
        commandTexts.push(entry.identifier);
      }
    }
  }
  if (Array.isArray(request.commandSegments)) {
    for (const segment of request.commandSegments) {
      if (!segment) continue;
      if (typeof segment.fullCommandText === 'string' && segment.fullCommandText.trim().length > 0) {
        commandTexts.push(segment.fullCommandText);
      }
      if (typeof segment.identifier === 'string' && segment.identifier.trim().length > 0) {
        commandTexts.push(segment.identifier);
      }
    }
  }
  if (commandTexts.length === 0) return DENY_SHELL_POLICY;

  // Whenever SDK metadata resolves any path inside allowedReadRoots, fail closed by requiring EVERY segment
  // to be a verified read-only command or bundled helper invocation so a safe literal read in one segment
  // can never authorize a subsequent unverified mutation segment.
  for (const text of commandTexts) {
    if (DENIED_SHELL_PATTERNS.some((pattern) => pattern.test(text))) return DENY_SHELL_POLICY;
    if (hasDeniedGitCommand(text)) return DENY_SHELL_POLICY;
    const readRootCheck = inspectReadRootCommand(
      text,
      canonicalRoot,
      readRoots,
      shellBaseDir,
      0,
      touchesReadRootInMetadata,
    );
    if (readRootCheck.disallowed) return DENY_SHELL_POLICY;
  }

  return APPROVED;
}

function summarizeTarget(request: GuardPermissionRequest): string | undefined {
  const raw = request.fileName ?? request.path ?? request.fullCommandText ?? request['url'];
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  // Preserve full target so downstream secret redaction sees complete PEM/token/header boundaries before truncating.
  return trimmed.length === 0 ? undefined : trimmed;
}

export function createPermissionGuard(
  workspaceRoot: string,
  options?: {
    onDecision?: (event: PermissionDecisionEvent) => void;
    allowedReadRoots?: readonly string[];
  },
): (request: GuardPermissionRequest) => GuardPermissionResult {
  const canonicalRoot = realpathSync(resolve(workspaceRoot));
  const allowedReadRoots = canonicalizeAllowedReadRoots(options?.allowedReadRoots, canonicalRoot);

  const evaluatePolicy = (request: GuardPermissionRequest): GuardPermissionResult => {
    if (request.requestSandboxBypass) return DENY_SANDBOX_BYPASS;
    switch (request.kind) {
      case 'read':
      case 'write':
        return checkFileRequest(request.kind, request, canonicalRoot, allowedReadRoots);
      case 'shell':
        return checkShellRequest(request, canonicalRoot, allowedReadRoots);
      case 'mcp':
      case 'url':
      default:
        return DENY_UNSUPPORTED_KIND;
    }
  };

  const decide = (request: GuardPermissionRequest): GuardPermissionResult => {
    // Always enforce Factory workspace and ADR 0030 restrictions first; only defer requests that policy would approve.
    const policy = evaluatePolicy(request);
    if (policy.kind === 'reject') return policy;
    if (request.managedApprovalRequired === true) return NO_RESULT;
    return policy;
  };

  return (request: GuardPermissionRequest): GuardPermissionResult => {
    const result = decide(request);
    if (options?.onDecision) {
      const target = summarizeTarget(request);
      options.onDecision({
        kind: request.kind,
        decision: result.kind,
        ...(typeof request.toolCallId === 'string' && request.toolCallId.length > 0 && { toolCallId: request.toolCallId }),
        ...(target !== undefined && { target }),
        ...(result.kind === 'reject' && { reason: result.feedback }),
      });
    }
    return result;
  };
}
