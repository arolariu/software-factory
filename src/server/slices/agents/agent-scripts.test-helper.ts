import { execFile, execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

export const repoRoot = resolve(fileURLToPath(new URL('../../../..', import.meta.url)));

export const VALIDATE_PLAN = 'agents/factory-planner/skills/factory-planner/scripts/validate-plan.mjs';
export const VALIDATE_VERDICT = 'agents/factory-reviewer/skills/factory-reviewer/scripts/validate-verdict.mjs';
export const CHECK_SCOPE = 'agents/factory-implementer/skills/factory-implementer/scripts/check-scope.mjs';
export const STAGE_EVIDENCE = 'agents/factory-implementer/skills/factory-visual-evidence/scripts/stage-evidence.mjs';
export const CHECK_MERGE_STATE = 'agents/factory-merger/skills/factory-merger/scripts/check-merge-state.mjs';

export const ALL_AGENT_SCRIPTS = [
  VALIDATE_PLAN,
  VALIDATE_VERDICT,
  CHECK_SCOPE,
  STAGE_EVIDENCE,
  CHECK_MERGE_STATE,
] as const;

export const NULL_HOOKS_PATH = process.platform === 'win32' ? 'NUL' : '/dev/null';

export interface ScriptResult {
  exitCode: number;
  stdout: string;
  stderr: string;
  json: Record<string, unknown> | null;
}

export type InProcessRunner = (
  argv: string[],
  options?: { cwd?: string; env?: NodeJS.ProcessEnv },
) => { exitCode: number; stdout: string; stderr: string };

const inProcessRunners = new Map<string, InProcessRunner>();

export async function preloadAgentScripts(): Promise<void> {
  if (inProcessRunners.size === ALL_AGENT_SCRIPTS.length) return;
  for (const relPath of ALL_AGENT_SCRIPTS) {
    const mod = (await import(pathToFileURL(resolve(repoRoot, relPath)).href)) as {
      runCli: InProcessRunner;
    };
    inProcessRunners.set(relPath, mod.runCli);
  }
}

export function parseJsonOrNull(text: string): Record<string, unknown> | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function runScriptSubprocess(
  scriptRelPath: string,
  args: string[],
  cwd?: string,
  extraEnv?: Record<string, string>,
): ScriptResult {
  const absScript = resolve(repoRoot, scriptRelPath);
  const env = extraEnv ? { ...process.env, ...extraEnv } : undefined;
  try {
    const stdout = execFileSync(process.execPath, [absScript, ...args], {
      cwd: cwd ?? repoRoot,
      ...(env !== undefined ? { env } : {}),
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    return { exitCode: 0, stdout, stderr: '', json: parseJsonOrNull(stdout) };
  } catch (error) {
    const err = error as { status?: number | null; stdout?: string | Buffer; stderr?: string | Buffer; code?: string };
    if (err.code === 'ENOENT' && err.status === undefined) {
      throw error;
    }
    const stdout = typeof err.stdout === 'string' ? err.stdout : err.stdout?.toString('utf8') ?? '';
    const stderr = typeof err.stderr === 'string' ? err.stderr : err.stderr?.toString('utf8') ?? '';
    return {
      exitCode: err.status ?? 1,
      stdout,
      stderr,
      json: parseJsonOrNull(stdout),
    };
  }
}

export function runScript(
  scriptRelPath: string,
  args: string[],
  cwd?: string,
  extraEnv?: Record<string, string>,
): ScriptResult {
  const runner = inProcessRunners.get(scriptRelPath);
  if (!runner) {
    return runScriptSubprocess(scriptRelPath, args, cwd, extraEnv);
  }
  const res = runner(args, {
    cwd: cwd ?? repoRoot,
    ...(extraEnv !== undefined ? { env: { ...process.env, ...extraEnv } } : {}),
  });
  return {
    exitCode: res.exitCode,
    stdout: res.stdout,
    stderr: res.stderr,
    json: parseJsonOrNull(res.stdout),
  };
}

export function git(cwd: string, args: string[]): string {
  return execFileSync(
    'git',
    [
      '-c', `core.hooksPath=${NULL_HOOKS_PATH}`,
      '-c', 'user.email=test@example.com',
      '-c', 'user.name=Test User',
      ...args,
    ],
    {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: NULL_HOOKS_PATH,
      },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  ).trim();
}

export function initGitRepo(dir: string): string {
  git(dir, ['init']);
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(join(dir, 'src', 'app.ts'), 'export const value = 1;\n', 'utf8');
  writeFileSync(join(dir, 'src', 'other.ts'), 'export const other = 1;\n', 'utf8');
  git(dir, ['add', '.']);
  git(dir, ['-c', 'user.email=test@example.com', '-c', 'user.name=Test User', 'commit', '-m', 'initial']);
  return git(dir, ['rev-parse', 'HEAD']);
}

export function gitCommit(cwd: string, message: string): string {
  git(cwd, ['-c', 'user.email=test@example.com', '-c', 'user.name=Test User', 'commit', '-m', message]);
  return git(cwd, ['rev-parse', 'HEAD']);
}

export async function gitAsync(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync(
    'git',
    [
      '-c', `core.hooksPath=${NULL_HOOKS_PATH}`,
      '-c', 'user.email=test@example.com',
      '-c', 'user.name=Test User',
      ...args,
    ],
    {
      cwd,
      env: {
        ...process.env,
        GIT_TERMINAL_PROMPT: '0',
        GIT_CONFIG_NOSYSTEM: '1',
        GIT_CONFIG_GLOBAL: NULL_HOOKS_PATH,
      },
      encoding: 'utf8',
      windowsHide: true,
    },
  );
  return stdout.trim();
}

export async function gitCommitAsync(cwd: string, message: string): Promise<string> {
  await gitAsync(cwd, ['commit', '-m', message]);
  return gitAsync(cwd, ['rev-parse', 'HEAD']);
}

export async function createGitTemplate(
  files?: Record<string, string | Buffer>,
  branch = 'main',
): Promise<{ root: string; headSha: string; dispose: () => void }> {
  const root = mkdtempSync(join(tmpdir(), 'factory-git-tpl-'));
  await gitAsync(root, ['init']);
  await gitAsync(root, ['checkout', '-B', branch]);
  let headSha = '';
  if (files && Object.keys(files).length > 0) {
    for (const [relPath, content] of Object.entries(files)) {
      const abs = join(root, relPath);
      mkdirSync(dirname(abs), { recursive: true });
      if (typeof content === 'string') {
        writeFileSync(abs, content, 'utf8');
      } else {
        writeFileSync(abs, content);
      }
    }
    await gitAsync(root, ['add', '.']);
    headSha = await gitCommitAsync(root, 'initial');
  }
  return {
    root,
    headSha,
    dispose: () => rmSync(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 }),
  };
}

export function makeScopedTempDir(
  prefix: string,
  registerCleanup: (fn: () => void) => void,
): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  registerCleanup(() => {
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  });
  return dir;
}

export function cloneTempGitDir(
  templateRoot: string,
  prefix: string,
  registerCleanup: (fn: () => void) => void,
): string {
  const dir = makeScopedTempDir(prefix, registerCleanup);
  cpSync(templateRoot, dir, { recursive: true });
  return dir;
}

export function makeMinimalPng(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
}
