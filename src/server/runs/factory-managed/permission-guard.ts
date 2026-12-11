import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

export type GuardPermissionFileEdit = {
  before?: { path?: string; [key: string]: unknown };
  after?: { path?: string; [key: string]: unknown };
  [key: string]: unknown;
};

export type GuardPermissionRequest = {
  kind: string;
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

export type GuardPermissionResult =
  | { kind: 'approved' }
  | { kind: 'denied-by-rules'; rules: readonly unknown[] };

const APPROVED: GuardPermissionResult = { kind: 'approved' };
const DENIED: GuardPermissionResult = { kind: 'denied-by-rules', rules: [] };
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

function executableName(token: string): string {
  const lastSep = Math.max(token.lastIndexOf('/'), token.lastIndexOf('\\'));
  return (lastSep >= 0 ? token.slice(lastSep + 1) : token).toLowerCase();
}

function tokenizeShellSegments(text: string): string[][] {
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
      if (quote === '"' && ch === '\\' && i + 1 < text.length) {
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
  for (const segment of tokenizeShellSegments(text)) {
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

function isAllowedShellPath(candidate: unknown, canonicalRoot: string, baseDir = canonicalRoot): boolean {
  const canonical = resolveCanonicalTarget(candidate, baseDir);
  if (canonical === null) return false;
  const segments = relativeSegments(canonicalRoot, canonical);
  return segments !== null && !isGitPath(segments) && !isWorkflowsPath(segments);
}

function checkFileRequest(
  kind: 'read' | 'write',
  request: GuardPermissionRequest,
  canonicalRoot: string,
): GuardPermissionResult {
  const paths = extractFilePaths(request);
  if (paths === null) return DENIED;

  for (const candidate of paths) {
    const canonical = resolveCanonicalTarget(candidate, canonicalRoot);
    if (canonical === null) return DENIED;
    const segments = relativeSegments(canonicalRoot, canonical);
    if (segments === null) return DENIED;
    if (kind === 'write' && segments.length === 0) return DENIED;
    if (isGitPath(segments)) return DENIED;
    if (kind === 'write' && isWorkflowsPath(segments)) return DENIED;
  }

  return APPROVED;
}

function checkShellRequest(request: GuardPermissionRequest, canonicalRoot: string): GuardPermissionResult {
  let shellBaseDir = canonicalRoot;
  if (request.resolvedWorkingDirectory !== undefined) {
    const canonicalCwd = resolveCanonicalTarget(request.resolvedWorkingDirectory, canonicalRoot);
    if (canonicalCwd === null) return DENIED;
    const cwdSegments = relativeSegments(canonicalRoot, canonicalCwd);
    if (cwdSegments === null || isGitPath(cwdSegments) || isWorkflowsPath(cwdSegments)) return DENIED;
    shellBaseDir = canonicalCwd;
  }

  if (request.possiblePaths !== undefined) {
    if (!Array.isArray(request.possiblePaths)) return DENIED;
    for (const candidate of request.possiblePaths) {
      if (!isAllowedShellPath(candidate, canonicalRoot, shellBaseDir)) return DENIED;
    }
  }

  if (request.resolvedPaths !== undefined) {
    if (request.resolvedPaths === null || typeof request.resolvedPaths !== 'object') return DENIED;
    if (Array.isArray(request.resolvedPaths)) {
      for (const candidate of request.resolvedPaths) {
        if (!isAllowedShellPath(candidate, canonicalRoot)) return DENIED;
      }
    } else {
      for (const [key, value] of Object.entries(request.resolvedPaths)) {
        const candidate: unknown = value === undefined ? key : value;
        if (!isAllowedShellPath(candidate, canonicalRoot)) return DENIED;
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
  if (commandTexts.length === 0) return DENIED;

  for (const text of commandTexts) {
    if (DENIED_SHELL_PATTERNS.some((pattern) => pattern.test(text))) return DENIED;
    if (hasDeniedGitCommand(text)) return DENIED;
  }

  return APPROVED;
}

export function createPermissionGuard(
  workspaceRoot: string,
): (request: GuardPermissionRequest) => GuardPermissionResult {
  const canonicalRoot = realpathSync(resolve(workspaceRoot));

  return (request: GuardPermissionRequest): GuardPermissionResult => {
    if (request.requestSandboxBypass) return DENIED;
    switch (request.kind) {
      case 'read':
      case 'write':
        return checkFileRequest(request.kind, request, canonicalRoot);
      case 'shell':
        return checkShellRequest(request, canonicalRoot);
      case 'mcp':
      case 'url':
      default:
        return DENIED;
    }
  };
}
