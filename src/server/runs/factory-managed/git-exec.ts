import { execFile, type ExecFileOptionsWithStringEncoding } from 'node:child_process';

export interface GitProbeResult {
  available: boolean;
  version: string | null;
  reasonCode: 'GIT_UNAVAILABLE' | null;
}

export interface GitAuth {
  username: string;
  token: string;
}

export type GitRunner = (
  args: readonly string[],
  options: { cwd?: string; env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal },
) => Promise<{ stdout: string; stderr: string }>;

export class GitExecError extends Error {
  readonly code: number | string | null;
  readonly stdout: string;
  readonly stderr: string;

  constructor(message: string, options: { code: number | string | null; stdout: string; stderr: string }) {
    super(message);
    this.name = 'GitExecError';
    this.code = options.code;
    this.stdout = options.stdout;
    this.stderr = options.stderr;
  }
}

const DEFAULT_GIT_TIMEOUT_MS = 120_000;
const PROBE_TIMEOUT_MS = 10_000;
const DEFAULT_PROBE_TTL_MS = 60_000;
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const ALLOWED_PARENT_ENV_KEYS = ['PATH', 'SystemRoot', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'PATHEXT'] as const;
const GIT_VERSION_PATTERN = /\bgit version (\d+)\.(\d+)([^\s]*)/i;
const BASIC_AUTH_PATTERN = /Authorization:\s*Basic\s+[A-Za-z0-9+/=]+/gi;

let cachedProbe: { expiresAt: number; result: GitProbeResult } | null = null;

export function getNullHooksPath(platform: NodeJS.Platform = process.platform): string {
  return platform === 'win32' ? 'NUL' : '/dev/null';
}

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

export async function probeGit(options?: {
  ttlMs?: number;
  exec?: GitRunner;
  now?: () => number;
  force?: boolean;
}): Promise<GitProbeResult> {
  const now = options?.now ?? Date.now;
  const ttlMs = options?.ttlMs ?? DEFAULT_PROBE_TTL_MS;
  const useDefaultCache = options?.exec === undefined;

  if (useDefaultCache && options?.force !== true && cachedProbe !== null && now() < cachedProbe.expiresAt) {
    return cachedProbe.result;
  }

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

  if (useDefaultCache) {
    cachedProbe = { expiresAt: now() + ttlMs, result };
  }
  return result;
}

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
  },
): Promise<{ stdout: string; stderr: string }> {
  const runner = options.exec ?? defaultGitRunner;
  const hooksPath = options.hooksPath ?? nullHooksPath;
  const fullArgs: readonly string[] = [
    '-c',
    `core.hooksPath=${hooksPath}`,
    '-c',
    'submodule.recurse=false',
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
    return await runner(fullArgs, runnerOptions);
  } catch (error) {
    const details = extractErrorDetails(error);
    throw new GitExecError(redactText(details.message, options.auth), {
      code: details.code,
      stdout: redactText(details.stdout, options.auth),
      stderr: redactText(details.stderr, options.auth),
    });
  }
}
