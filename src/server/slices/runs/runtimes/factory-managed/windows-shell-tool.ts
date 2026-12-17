import { spawn, type ChildProcess } from 'node:child_process';
import { addAbortListener } from 'node:events';
import { existsSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import type { GuardPermissionRequest, GuardPermissionResult } from './permission-guard/guard.js';
import { runOnWindowsHiddenDesktop } from './windows-hidden-desktop.js';

/** Built-in shell tool names excluded on Windows in favor of the headless PowerShell tool. */
export const WINDOWS_EXCLUDED_SHELL_TOOLS = [
  'builtin:write_powershell',
  'builtin:read_powershell',
  'builtin:stop_powershell',
  'builtin:list_powershell',
] as const;

const DEFAULT_COMMAND_TIMEOUT_MS = 120_000;
const MIN_COMMAND_TIMEOUT_MS = 1_000;
const MAX_COMMAND_TIMEOUT_MS = 600_000;
const DEFAULT_MAX_OUTPUT_BYTES = 128 * 1024;
const OUTPUT_TRUNCATION_NOTE = '\n... [output truncated]';
const DEFAULT_WINDOWS_PATHEXT = '.COM;.EXE;.BAT;.CMD;.VBS;.VBE;.JS;.JSE;.WSF;.WSH;.MSC';

function buildHeadlessWindowsEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const sysRoot = base['SystemRoot'] ?? 'C:\\Windows';
  return {
    GIT_PAGER: 'cat',
    PAGER: 'cat',
    GIT_TERMINAL_PROMPT: '0',
    CI: '1',
    NO_COLOR: '1',
    PATHEXT: DEFAULT_WINDOWS_PATHEXT,
    ComSpec: `${sysRoot}\\System32\\cmd.exe`,
    ...base,
  };
}

export interface HeadlessToolResult {
  textResultForLlm: string;
  resultType: 'success' | 'failure' | 'rejected' | 'denied' | 'timeout';
  error?: string;
}

export interface HeadlessToolInvocation {
  toolCallId?: string;
  signal?: AbortSignal;
}

export interface LocalSdkTool {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  overridesBuiltInTool?: boolean;
  skipPermission: true;
  defer: 'never';
  handler: (args: Record<string, unknown>, invocation?: HeadlessToolInvocation) => Promise<HeadlessToolResult>;
}

/** Resolves `pwsh.exe` or Windows `powershell.exe` from `env`. */
export function resolveWindowsPowerShellExecutable(env: NodeJS.ProcessEnv = process.env): string {
  const pathValue = env['PATH'] ?? env['Path'] ?? '';
  for (const dir of pathValue.split(delimiter)) {
    const trimmed = dir.trim().replace(/^"|"$/g, '');
    if (!trimmed) continue;
    const pwsh = join(trimmed, 'pwsh.exe');
    if (existsSync(pwsh)) return pwsh;
  }
  return 'powershell.exe';
}

function clampTimeoutMs(args: Record<string, unknown>, fallbackMs: number): number {
  const rawTimeout = args['timeout_ms'];
  if (typeof rawTimeout === 'number' && Number.isFinite(rawTimeout)) {
    return Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(MIN_COMMAND_TIMEOUT_MS, Math.round(rawTimeout)));
  }
  const rawInitialWait = args['initial_wait'];
  if (typeof rawInitialWait === 'number' && Number.isFinite(rawInitialWait)) {
    return Math.min(MAX_COMMAND_TIMEOUT_MS, Math.max(MIN_COMMAND_TIMEOUT_MS, Math.round(rawInitialWait * 1_000)));
  }
  return fallbackMs;
}

function killProcessTree(child: ChildProcess, spawnFn: typeof spawn): void {
  if (child.pid !== undefined && process.platform === 'win32') {
    try {
      const killer = spawnFn('taskkill.exe', ['/T', '/F', '/PID', String(child.pid)], {
        stdio: 'ignore',
        windowsHide: true,
        shell: false,
      });
      killer.on('error', () => undefined);
    } catch {
      // Fall through to direct child.kill().
    }
  }
  try {
    child.kill();
  } catch {
    // Process already exited.
  }
}

/** Creates the Windows `windowsHide: true` PowerShell tool guarded by `permissionGuard`. */
export function createWindowsHeadlessPowerShellTool(options: {
  workspacePath: string;
  env: NodeJS.ProcessEnv;
  permissionGuard: (request: GuardPermissionRequest) => GuardPermissionResult;
  signal?: AbortSignal;
  shellExecutable?: string;
  defaultTimeoutMs?: number;
  maxOutputBytes?: number;
  spawnFn?: typeof spawn;
}): LocalSdkTool {
  const {
    workspacePath,
    env,
    permissionGuard,
    signal: sessionSignal,
    shellExecutable = resolveWindowsPowerShellExecutable(env),
    defaultTimeoutMs = DEFAULT_COMMAND_TIMEOUT_MS,
    maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
    spawnFn,
  } = options;
  const effectiveSpawn = spawnFn ?? spawn;

  return {
    name: 'powershell',
    description:
      'Runs a PowerShell command headlessly inside the run workspace without opening a visible terminal window.',
    parameters: {
      type: 'object',
      properties: {
        command: {
          type: 'string',
          description: 'The PowerShell command to execute.',
        },
        description: {
          type: 'string',
          description: 'Short description of what the command does.',
        },
        initial_wait: {
          type: 'number',
          description: 'Optional timeout in seconds (1-600).',
        },
        timeout_ms: {
          type: 'number',
          description: 'Optional timeout in milliseconds (1000-600000).',
        },
      },
      required: ['command'],
    },
    overridesBuiltInTool: true,
    skipPermission: true,
    defer: 'never',
    async handler(args, invocation): Promise<HeadlessToolResult> {
      const command = typeof args['command'] === 'string' ? args['command'] : '';
      if (command.trim().length === 0) {
        return {
          resultType: 'failure',
          textResultForLlm: 'PowerShell command must be a non-empty string.',
          error: 'PowerShell command must be a non-empty string.',
        };
      }

      const decision = permissionGuard({
        kind: 'shell',
        ...(invocation?.toolCallId ? { toolCallId: invocation.toolCallId } : {}),
        fullCommandText: command,
        resolvedWorkingDirectory: workspacePath,
      });
      if (decision.kind === 'reject') {
        return {
          resultType: 'denied',
          textResultForLlm: decision.feedback,
          error: decision.feedback,
        };
      }

      if (sessionSignal?.aborted || invocation?.signal?.aborted) {
        return {
          resultType: 'failure',
          textResultForLlm: 'Command cancelled because the session was aborted.',
          error: 'Command cancelled because the session was aborted.',
        };
      }

      const timeoutMs = clampTimeoutMs(args, defaultTimeoutMs);
      const headlessEnv = buildHeadlessWindowsEnv(env);

      // In production on Windows (when no test spawnFn is injected), run the entire process tree
      // on an invisible Win32 desktop (`WinSta0\SoftwareFactoryHeadless`) with a kill-on-close Job Object
      // so third-party grandchildren (npm -> cmd.exe, vitest, Start-Process) can never open visible windows.
      if (!spawnFn && process.platform === 'win32') {
        const encoded = Buffer.from(command, 'utf16le').toString('base64');
        const hidden = await runOnWindowsHiddenDesktop({
          executable: shellExecutable,
          args: ['-NoProfile', '-NoLogo', '-NonInteractive', '-EncodedCommand', encoded],
          cwd: workspacePath,
          env: headlessEnv,
          timeoutMs,
          maxOutputBytes,
          signals: [sessionSignal, invocation?.signal],
        });
        if (hidden !== null) {
          if (hidden.error) {
            return {
              resultType: 'failure',
              textResultForLlm: `Failed to execute PowerShell command: ${hidden.error}`,
              error: hidden.error,
            };
          }
          const output = hidden.truncated ? `${hidden.output}${OUTPUT_TRUNCATION_NOTE}` : hidden.output;
          if (hidden.timedOut) {
            const msg = `Command timed out after ${timeoutMs}ms.`;
            return { resultType: 'timeout', textResultForLlm: output ? `${output}\n${msg}` : msg, error: msg };
          }
          if (hidden.aborted) {
            const msg = 'Command aborted.';
            return { resultType: 'failure', textResultForLlm: output ? `${output}\n${msg}` : msg, error: msg };
          }
          if (hidden.exitCode === 0) {
            return { resultType: 'success', textResultForLlm: output || '(no output)' };
          }
          const exitMessage = `Command exited with code ${hidden.exitCode ?? 'unknown'}.`;
          return {
            resultType: 'failure',
            textResultForLlm: output ? `${output}\n${exitMessage}` : exitMessage,
            error: exitMessage,
          };
        }
      }

      return await new Promise<HeadlessToolResult>((resolveResult) => {
        let settled = false;
        let timedOut = false;
        let aborted = false;
        let outputBytes = 0;
        let truncated = false;
        const chunks: string[] = [];

        const child = effectiveSpawn(
          shellExecutable,
          ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', command],
          {
            cwd: workspacePath,
            env: headlessEnv,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
            shell: false,
          },
        );

        const appendChunk = (buf: Buffer | string): void => {
          if (truncated) return;
          const text = typeof buf === 'string' ? buf : buf.toString('utf8');
          const byteLen = Buffer.byteLength(text, 'utf8');
          if (outputBytes + byteLen > maxOutputBytes) {
            const remaining = Math.max(0, maxOutputBytes - outputBytes);
            if (remaining > 0) {
              chunks.push(Buffer.from(text, 'utf8').subarray(0, remaining).toString('utf8'));
            }
            truncated = true;
            return;
          }
          outputBytes += byteLen;
          chunks.push(text);
        };

        child.stdout?.on('data', appendChunk);
        child.stderr?.on('data', appendChunk);

        const onAbort = (): void => {
          aborted = true;
          killProcessTree(child, effectiveSpawn);
        };

        const sessionAbortHandle = sessionSignal ? addAbortListener(sessionSignal, onAbort) : null;
        const callAbortHandle = invocation?.signal ? addAbortListener(invocation.signal, onAbort) : null;

        const timer = setTimeout(() => {
          timedOut = true;
          killProcessTree(child, effectiveSpawn);
        }, timeoutMs);

        const finish = (result: HeadlessToolResult): void => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          sessionAbortHandle?.[Symbol.dispose]();
          callAbortHandle?.[Symbol.dispose]();
          resolveResult(result);
        };

        child.on('error', (error) => {
          const message = error instanceof Error ? error.message : String(error);
          finish({
            resultType: 'failure',
            textResultForLlm: `Failed to execute PowerShell command: ${message}`,
            error: message,
          });
        });

        child.on('close', (code) => {
          const rawOutput = chunks.join('').trimEnd();
          const output = truncated ? `${rawOutput}${OUTPUT_TRUNCATION_NOTE}` : rawOutput;

          if (timedOut) {
            const msg = `Command timed out after ${timeoutMs}ms.`;
            finish({
              resultType: 'timeout',
              textResultForLlm: output ? `${output}\n${msg}` : msg,
              error: msg,
            });
            return;
          }

          if (aborted) {
            const msg = 'Command aborted.';
            finish({
              resultType: 'failure',
              textResultForLlm: output ? `${output}\n${msg}` : msg,
              error: msg,
            });
            return;
          }

          if (code === 0) {
            finish({
              resultType: 'success',
              textResultForLlm: output || '(no output)',
            });
            return;
          }

          const exitMessage = `Command exited with code ${code ?? 'unknown'}.`;
          finish({
            resultType: 'failure',
            textResultForLlm: output ? `${output}\n${exitMessage}` : exitMessage,
            error: exitMessage,
          });
        });
      });
    },
  };
}
