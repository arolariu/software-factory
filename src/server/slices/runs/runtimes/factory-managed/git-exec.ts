import { metrics, SpanKind, SpanStatusCode, trace } from '@opentelemetry/api';
import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process';
import type { VerifiedSourceDto } from '../../../../../shared/slices/repo-connectors/schemas.js';
import { transientGitFailure } from '../../../../core/provider/git-refresh.js';
import { recordSafeFailure } from '../../../../core/telemetry/errors.js';

export interface GitProbeResult {
  available: boolean;
  version: string | null;
  reasonCode: 'GIT_UNAVAILABLE' | null;
}

export interface GitAuth {
  username: string;
  token: string;
  seed?(path: string, branch: string, remote: string, signal?: AbortSignal, expected?: VerifiedSourceDto): Promise<boolean>;
}

export type GitRunner = (
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

/** Structured error thrown when a spawned `git` command exits non-zero, times out, or aborts. */
export class GitExecError extends Error {
  readonly code: number | string | null;
  readonly subcommand: string;
  readonly stdout: string;
  readonly stderr: string;
  readonly transient: ReturnType<typeof transientGitFailure>;

  constructor(
    message: string,
    options: { code: number | string | null; subcommand?: string; stdout: string; stderr: string;
      transient?: ReturnType<typeof transientGitFailure> },
  ) {
    super(message);
    this.name = 'GitExecError';
    this.code = options.code;
    this.subcommand = options.subcommand ?? 'other';
    this.stdout = options.stdout;
    this.stderr = options.stderr;
    this.transient = options.transient;
  }
}

interface GitErrorClassification {
  scope: 'local' | 'remote';
  lockedPaths: string[];
}

const REMOTE_GIT_SUBCOMMANDS = new Set(['fetch', 'clone', 'ls-remote', 'push', 'pull']);
const FAILED_TO_REMOVE_PATTERN = /failed to remove ([^\r\n:]+):/gi;
const UNABLE_TO_UNLINK_PATTERN = /unable to unlink(?: old)? '([^'\r\n]+)'/gi;
const INDEX_LOCK_PATTERN = /unable to create '[^'\r\n]*?(\.git[/\\][^\r\n']+\.lock)'/gi;
const LOCAL_LOCK_HINT_PATTERN =
  /\b(?:invalid argument|permission denied|device or resource busy|operation not permitted|directory not empty|ebusy|eacces|eperm|enospc|index\.lock)\b/i;
const MAX_LOCKED_PATHS = 3;

function sanitizeRelativeLockedPath(raw: string): string | null {
  const trimmed = raw.trim().replace(/^['"]|['"]$/g, '').replace(/\\/g, '/');
  if (trimmed.length === 0) return null;
  // Never leak absolute host paths (drive letters or leading slashes); keep only the trailing safe name.
  const withoutAbs = /^[a-zA-Z]:\//.test(trimmed) || trimmed.startsWith('/')
    ? trimmed.split('/').filter(Boolean).slice(-2).join('/')
    : trimmed;
  const clean = withoutAbs.replace(/[\u0000-\u001F\u007F]/g, '').slice(0, 120);
  return clean.length > 0 ? clean : null;
}

/** Classifies a `GitExecError` into `local` vs `remote` scope and extracts locked paths. */
export function classifyGitError(error: GitExecError): GitErrorClassification {
  const combined = `${error.stderr}\n${error.message}`;
  const seen = new Set<string>();
  const lockedPaths: string[] = [];

  for (const pattern of [FAILED_TO_REMOVE_PATTERN, UNABLE_TO_UNLINK_PATTERN, INDEX_LOCK_PATTERN]) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(combined)) !== null) {
      const candidate = sanitizeRelativeLockedPath(match[1] ?? '');
      if (candidate !== null && !seen.has(candidate)) {
        seen.add(candidate);
        lockedPaths.push(candidate);
      }
    }
  }

  const hasLocalLockHint = lockedPaths.length > 0 || LOCAL_LOCK_HINT_PATTERN.test(combined);
  const scope: 'local' | 'remote' =
    !hasLocalLockHint && REMOTE_GIT_SUBCOMMANDS.has(error.subcommand) ? 'remote' : 'local';

  return { scope, lockedPaths };
}

/** Formats a concise diagnostic summary for a local workspace `GitExecError`. */
export function formatLocalWorkspaceGitSummary(error: GitExecError, classification = classifyGitError(error)): string {
  const sub = error.subcommand === 'other' ? 'git' : `git ${error.subcommand}`;
  if (classification.lockedPaths.length > 0) {
    const shown = classification.lockedPaths.slice(0, MAX_LOCKED_PATHS).join(', ');
    const more = classification.lockedPaths.length > MAX_LOCKED_PATHS
      ? ` (+${classification.lockedPaths.length - MAX_LOCKED_PATHS} more)`
      : '';
    return `Local workspace ${sub} failed because files are locked (${shown}${more})`;
  }
  const codeSuffix = error.code !== null ? ` (exit ${error.code})` : '';
  return `Local workspace ${sub} failed${codeSuffix}`;
}

const GIT_SCOPE = 'software-factory.git';
const DEFAULT_GIT_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_TTL_MS = 60_000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const ALLOWED_PARENT_ENV_KEYS = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'PATHEXT'] as const;
const GIT_VERSION_PATTERN = /\bgit version (\d+)\.(\d+)([^\s]*)/i;
const BASIC_AUTH_PATTERN = /Authorization:\s*Basic\s+[A-Za-z0-9+/=]+/gi;
const GIT_FLAGS_WITH_VALUE = new Set(['-c', '-C', '--git-dir', '--work-tree', '--namespace', '--config-env']);
const ALLOWED_GIT_SUBCOMMANDS = new Set([
  'add', 'branch', 'cat-file', 'checkout', 'cherry-pick', 'clean', 'clone', 'commit', 'config',
  'diff', 'fetch', 'for-each-ref', 'fsck', 'gc', 'hash-object', 'init', 'log', 'ls-remote',
  'merge', 'merge-base', 'merge-tree', 'mv', 'other', 'probe', 'pull', 'push', 'rebase', 'remote',
  'reset', 'rev-list', 'rev-parse', 'rm', 'show', 'stash', 'status', 'symbolic-ref', 'tag',
  'update-ref', 'version', 'worktree',
]);

let cachedProbe: { expiresAt: number; result: GitProbeResult } | null = null;

function extractGitSubcommand(args: readonly string[]): string {
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (GIT_FLAGS_WITH_VALUE.has(arg)) {
      i += 1;
      continue;
    }
    if (arg.startsWith('-')) continue;
    const candidate = arg.toLowerCase();
    return ALLOWED_GIT_SUBCOMMANDS.has(candidate) ? candidate : 'other';
  }
  return 'other';
}

/** Returns the platform-appropriate inert `core.hooksPath` (`NUL` on Windows, `/dev/null` on POSIX). */
export function getNullHooksPath(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null';
}

/** Inert `core.hooksPath` disabling repository Git hooks on the current host platform. */
export const nullHooksPath = getNullHooksPath();

function buildGitEnv(extraEnv?: Record<string, string>, auth?: GitAuth): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ALLOWED_PARENT_ENV_KEYS) {
    const value = process.env[key];
    if (value !== undefined) {
      env[key] = value;
    }
  }
  if (extraEnv !== undefined) {
    for (const [key, value] of Object.entries(extraEnv)) {
      env[key] = value;
    }
  }

  // Enforce non-interactive, isolated git configuration regardless of parent or caller env.
  env['GIT_TERMINAL_PROMPT'] = '0';
  env['GIT_CONFIG_NOSYSTEM'] = '1';
  env['GIT_CONFIG_GLOBAL'] = nullHooksPath;

  if (auth !== undefined) {
    const encoded = Buffer.from(`${auth.username}:${auth.token}`, 'utf8').toString('base64');
    env['GIT_CONFIG_COUNT'] = '1';
    env['GIT_CONFIG_KEY_0'] = 'http.extraHeader';
    env['GIT_CONFIG_VALUE_0'] = `Authorization: Basic ${encoded}`;
  }

  return env;
}

function redactText(text: string, auth?: GitAuth): string {
  let sanitized = text.replace(BASIC_AUTH_PATTERN, 'Authorization: Basic [REDACTED]');
  if (auth !== undefined) {
    const encoded = Buffer.from(`${auth.username}:${auth.token}`, 'utf8').toString('base64');
    sanitized = sanitized.replaceAll(encoded, '[REDACTED]');
    if (auth.token.length > 0) {
      sanitized = sanitized.replaceAll(auth.token, '[REDACTED]');
    }
  }
  return sanitized;
}

function extractErrorDetails(error: unknown): {
  message: string;
  code: number | string | null;
  stdout: string;
  stderr: string;
} {
  if (error instanceof Error) {
    const record = error as Error & { code?: unknown; stdout?: unknown; stderr?: unknown };
    const code = typeof record.code === 'number' || typeof record.code === 'string' ? record.code : null;
    const stdout = typeof record.stdout === 'string' ? record.stdout : '';
    const stderr = typeof record.stderr === 'string' ? record.stderr : '';
    return { message: error.message, code, stdout, stderr };
  }
  return { message: String(error), code: null, stdout: '', stderr: '' };
}

function defaultGitRunner(
  args: readonly string[],
  options: { cwd?: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal },
): Promise<{ stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const execOptions: ExecFileOptionsWithStringEncoding = {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      maxBuffer: MAX_BUFFER_BYTES,
      env: options.env,
      timeout: options.timeoutMs,
    };
    if (options.cwd !== undefined) execOptions.cwd = options.cwd;
    if (options.signal !== undefined) execOptions.signal = options.signal;

    execFile('git', [...args], execOptions, (error, stdout, stderr) => {
      if (error !== null) {
        reject(Object.assign(error, { stdout, stderr }));
        return;
      }
      resolve({ stdout, stderr });
    });
  });
}

/** Probes the host `git` binary and verifies version `>= 2.38` (`merge-tree --write-tree` support). */
export async function probeGit(options?: {
  ttlMs?: number;
  exec?: GitRunner;
  now?: () => number;
  force?: boolean;
}): Promise<GitProbeResult> {
  return trace.getTracer(GIT_SCOPE).startActiveSpan(
    'git.probe',
    { kind: SpanKind.CLIENT, attributes: { 'git.subcommand': 'probe' } },
    async (span) => {
      const now = options?.now ?? Date.now;
      const ttlMs = options?.ttlMs ?? DEFAULT_PROBE_TTL_MS;
      const useDefaultCache = options?.exec === undefined;

      try {
        if (useDefaultCache && options?.force !== true && cachedProbe !== null && now() < cachedProbe.expiresAt) {
          const cached = cachedProbe.result;
          span.setAttribute('cache', 'hit');
          span.setAttribute('operation.outcome', cached.available ? 'success' : 'failure');
          if (cached.reasonCode) span.setAttribute('reason.code', cached.reasonCode);
          span.setStatus(
            cached.available
              ? { code: SpanStatusCode.OK }
              : { code: SpanStatusCode.ERROR, message: cached.reasonCode ?? 'GIT_UNAVAILABLE' },
          );
          return cached;
        }

        span.setAttribute('cache', 'miss');
        const start = performance.now();
        const runner = options?.exec ?? defaultGitRunner;
        let result: GitProbeResult;
        try {
          const { stdout } = await runner(['--version'], {
            env: buildGitEnv(),
            timeoutMs: PROBE_TIMEOUT_MS,
          });
          const match = GIT_VERSION_PATTERN.exec(stdout);
          if (match === null) {
            result = { available: false, version: null, reasonCode: 'GIT_UNAVAILABLE' };
          } else {
            const majorStr = match[1]!;
            const minorStr = match[2]!;
            const suffix = match[3]!;
            const major = Number.parseInt(majorStr, 10);
            const minor = Number.parseInt(minorStr, 10);
            const version = `${majorStr}.${minorStr}${suffix}`;
            const supported = major > 2 || (major === 2 && minor >= 38);
            result = supported
              ? { available: true, version, reasonCode: null }
              : { available: false, version, reasonCode: 'GIT_UNAVAILABLE' };
          }
        } catch {
          result = { available: false, version: null, reasonCode: 'GIT_UNAVAILABLE' };
        }

        const outcome = result.available ? 'success' : 'failure';
        span.setAttribute('operation.outcome', outcome);
        if (result.reasonCode) span.setAttribute('reason.code', result.reasonCode);
        span.setStatus(
          result.available
            ? { code: SpanStatusCode.OK }
            : { code: SpanStatusCode.ERROR, message: result.reasonCode ?? 'GIT_UNAVAILABLE' },
        );
        const meter = metrics.getMeter(GIT_SCOPE);
        const labels = { 'git.subcommand': 'probe', 'operation.outcome': outcome };
        meter.createCounter('factory.git.exec.count').add(1, labels);
        meter.createHistogram('factory.git.exec.duration', { unit: 's' }).record((performance.now() - start) / 1_000, labels);

        if (useDefaultCache) {
          cachedProbe = { expiresAt: now() + ttlMs, result };
        }
        return result;
      } finally {
        span.end();
      }
    },
  );
}

/** Executes `git` headlessly (`windowsHide: true`) with transient HTTP header auth and secret scrubbing. */
export async function runGit(
  args: readonly string[],
  options: {
    cwd: string;
    hooksPath?: string;
    auth?: GitAuth;
    env?: Record<string, string>;
    timeoutMs?: number;
    signal?: AbortSignal;
    exec?: GitRunner;
    expectedExitCodes?: readonly number[];
  },
): Promise<{ stdout: string; stderr: string }> {
  const subcommand = extractGitSubcommand(args);
  return trace.getTracer(GIT_SCOPE).startActiveSpan(
    `git.exec.${subcommand}`,
    { kind: SpanKind.CLIENT, attributes: { 'git.subcommand': subcommand } },
    async (span) => {
      const start = performance.now();
      let outcome: 'success' | 'failure' = 'success';
      let timedOut = false;
      let errorCode: string | undefined;

      const runner = options.exec ?? defaultGitRunner;
      const hooksPath = options.hooksPath ?? nullHooksPath;
      const fullArgs: readonly string[] = [
        '-c',
        `core.hooksPath=${hooksPath}`,
        '-c',
        'submodule.recurse=false',
        // Git on Windows refuses paths over 260 characters otherwise.
        '-c',
        'core.longpaths=true',
        ...args,
      ];
      const env = buildGitEnv(options.env, options.auth);
      const runnerOptions: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number; signal?: AbortSignal } = {
        cwd: options.cwd,
        env,
        timeoutMs: options.timeoutMs ?? DEFAULT_GIT_TIMEOUT_MS,
      };
      if (options.signal !== undefined) {
        runnerOptions.signal = options.signal;
      }

      try {
        const output = await runner(fullArgs, runnerOptions);
        span.setAttribute('git.exit_code', 0);
        span.setAttribute('operation.outcome', 'success');
        span.setStatus({ code: SpanStatusCode.OK });
        return output;
      } catch (error) {
        const details = extractErrorDetails(error);
        const killed = error instanceof Error && (error as Error & { killed?: unknown }).killed === true;
        timedOut = killed || details.code === 'ETIMEDOUT' || options.signal?.aborted === true;

        const gitError = new GitExecError(redactText(details.message, options.auth), {
          code: details.code,
          subcommand,
          stdout: redactText(details.stdout, options.auth),
          stderr: redactText(details.stderr, options.auth),
          transient: options.auth && subcommand === 'fetch' && !timedOut && details.code === 128
            ? transientGitFailure(details.stderr) : undefined,
        });

        const isNumericExitCode = typeof details.code === 'number' && Number.isInteger(details.code);
        if (isNumericExitCode) {
          span.setAttribute('git.exit_code', details.code as number);
        }

        const isExpectedExit =
          !timedOut &&
          isNumericExitCode &&
          options.expectedExitCodes !== undefined &&
          options.expectedExitCodes.includes(details.code as number);

        if (isExpectedExit) {
          outcome = 'success';
          span.setAttribute('operation.outcome', 'success');
          span.setStatus({ code: SpanStatusCode.OK });
          throw gitError;
        }

        outcome = 'failure';
        const failAttrs: Record<string, unknown> = { 'git.subcommand': subcommand };
        if (isNumericExitCode) {
          failAttrs['git.exit_code'] = details.code;
        }
        if (timedOut) {
          span.setAttribute('git.timed_out', true);
          failAttrs['git.timed_out'] = true;
        }
        span.setAttribute('operation.outcome', 'failure');
        const recorded = recordSafeFailure(gitError, 'error', failAttrs);
        errorCode = recorded.code;
        throw gitError;
      } finally {
        const meter = metrics.getMeter(GIT_SCOPE);
        const labels = {
          'git.subcommand': subcommand,
          'operation.outcome': outcome,
          ...(timedOut ? { 'git.timed_out': true } : {}),
          ...(errorCode !== undefined ? { 'error.code': errorCode } : {}),
        };
        meter.createCounter('factory.git.exec.count').add(1, labels);
        meter.createHistogram('factory.git.exec.duration', { unit: 's' }).record((performance.now() - start) / 1_000, labels);
        span.end();
      }
    },
  );
}
