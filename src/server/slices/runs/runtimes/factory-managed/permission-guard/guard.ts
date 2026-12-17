import { realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  APPROVED,
  canonicalizeAllowedReadRoots,
  DENIED_SHELL_PATTERNS,
  DENY_OUTSIDE_WORKSPACE,
  DENY_PROTECTED_PATH,
  DENY_SANDBOX_BYPASS,
  DENY_SHELL_POLICY,
  DENY_UNSUPPORTED_KIND,
  extractFilePaths,
  hasDeniedGitCommand,
  inspectReadRootCommand,
  isAllowedShellPath,
  isGitPath,
  isWorkflowsPath,
  matchAllowedReadRoot,
  NO_RESULT,
  relativeSegments,
  resolveCanonicalTarget,
  type AllowedReadRoots,
  type GuardPermissionFileEdit,
  type GuardPermissionRequest,
  type GuardPermissionResult,
  type PermissionDecisionEvent,
} from './rules.js';

export type {
  GuardPermissionFileEdit,
  GuardPermissionRequest,
  GuardPermissionResult,
  PermissionDecisionEvent,
};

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
    if (cwdSegments === null || isGitPath(cwdSegments) || isWorkflowsPath(cwdSegments)) {
      return DENY_SHELL_POLICY;
    }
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
    if (request.resolvedPaths === null || typeof request.resolvedPaths !== 'object') {
      return DENY_SHELL_POLICY;
    }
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
  return trimmed.length === 0 ? undefined : trimmed;
}

/**
 * Creates a factory-managed Copilot SDK `onPermissionRequest` guard enforcing workspace path confinement,
 * `.git` and `.github/workflows` protection, read-only plugin roots, and shell/MCP/URL policy.
 */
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
        ...(typeof request.toolCallId === 'string' &&
          request.toolCallId.length > 0 && { toolCallId: request.toolCallId }),
        ...(target !== undefined && { target }),
        ...(result.kind === 'reject' && { reason: result.feedback }),
      });
    }
    return result;
  };
}
