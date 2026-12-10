import { lstatSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, relative, resolve } from 'node:path';

export type GuardPermissionRequest = {
  kind: string;
  path?: string;
  fileName?: string;
  fullCommandText?: string;
  commands?: readonly { identifier?: string; readOnly?: boolean }[];
  possiblePaths?: readonly string[];
  [key: string]: unknown;
};

export type GuardPermissionResult =
  | { kind: 'approved' }
  | { kind: 'denied-by-rules'; rules: readonly unknown[] };

const APPROVED: GuardPermissionResult = { kind: 'approved' };
const DENIED: GuardPermissionResult = { kind: 'denied-by-rules', rules: [] };
const MAX_SYMLINK_DEPTH = 40;

const DENIED_SHELL_PATTERNS: readonly RegExp[] = [
  /\bgit\b(?:\s+(?:-[A-Za-z]|--[\w-]+)(?:=\S+|\s+\S+)?)*\s+(?:push|remote)\b/i,
  /\bgit\b[^;&|\n]*\bconfig\b[^;&|\n]*(?:--global|--system)\b/i,
  /credential-|\bcredential\.helper\b|\bGIT_ASKPASS\b/i,
  /(?:^|[\s"'=;/\\])\.git(?:[/\\]|$|[\s"';&|])/i,
  /(?:^|[\s"'=;/\\])\.github[/\\]workflows(?:[/\\]|$|[\s"';&|])/i,
];

function resolveCanonicalTarget(inputPath: string, canonicalRoot: string, depth = 0): string | null {
  if (depth > MAX_SYMLINK_DEPTH) return null;
  const trimmed = inputPath.trim();
  if (trimmed.length === 0 || trimmed.includes('\0')) return null;

  const absolute = resolve(canonicalRoot, trimmed);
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

function isGitPath(segments: readonly string[]): boolean {
  return segments.some((segment) => segment.toLowerCase() === '.git');
}

function isWorkflowsPath(segments: readonly string[]): boolean {
  return (
    segments.length >= 2 &&
    segments[0]!.toLowerCase() === '.github' &&
    segments[1]!.toLowerCase() === 'workflows'
  );
}

function extractFilePaths(request: GuardPermissionRequest): string[] | null {
  const paths: string[] = [];
  if (request.path !== undefined) paths.push(request.path);
  if (request.fileName !== undefined) paths.push(request.fileName);
  if (request.possiblePaths !== undefined) {
    for (const candidate of request.possiblePaths) {
      paths.push(candidate);
    }
  }
  return paths.length > 0 ? paths : null;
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
  if (request.possiblePaths !== undefined) {
    for (const candidate of request.possiblePaths) {
      const canonical = resolveCanonicalTarget(candidate, canonicalRoot);
      if (canonical === null) return DENIED;
      const segments = relativeSegments(canonicalRoot, canonical);
      if (segments === null || isGitPath(segments) || isWorkflowsPath(segments)) return DENIED;
    }
  }

  const commandTexts: string[] = [];
  if (typeof request.fullCommandText === 'string' && request.fullCommandText.trim().length > 0) {
    commandTexts.push(request.fullCommandText);
  }
  if (request.commands !== undefined) {
    for (const entry of request.commands) {
      if (typeof entry.identifier === 'string' && entry.identifier.trim().length > 0) {
        commandTexts.push(entry.identifier);
      }
    }
  }
  if (commandTexts.length === 0) return DENIED;

  for (const text of commandTexts) {
    if (DENIED_SHELL_PATTERNS.some((pattern) => pattern.test(text))) return DENIED;
  }

  return APPROVED;
}

export function createPermissionGuard(
  workspaceRoot: string,
): (request: GuardPermissionRequest) => GuardPermissionResult {
  const canonicalRoot = realpathSync(resolve(workspaceRoot));

  return (request: GuardPermissionRequest): GuardPermissionResult => {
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
