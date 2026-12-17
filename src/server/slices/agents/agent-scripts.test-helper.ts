import { execFileSync } from 'node:child_process';
import { mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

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

export function makeMinimalPng(): Buffer {
  return Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
}
