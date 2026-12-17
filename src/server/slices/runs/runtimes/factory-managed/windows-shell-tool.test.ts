import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ChildProcess, spawn } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createPermissionGuard } from './permission-guard/guard.js';
import {
  createWindowsHeadlessPowerShellTool,
  resolveWindowsPowerShellExecutable,
  WINDOWS_EXCLUDED_SHELL_TOOLS,
} from './windows-shell-tool.js';

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function createFakeChild() {
  const proc = new EventEmitter() as EventEmitter & {
    pid: number;
    stdout: EventEmitter;
    stderr: EventEmitter;
    kill: ReturnType<typeof vi.fn>;
  };
  proc.pid = 12345;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.kill = vi.fn();
  return proc;
}

describe('createWindowsHeadlessPowerShellTool', () => {
  it('resolves pwsh.exe from PATH when present and falls back to powershell.exe', () => {
    const dir = makeTempDir('factory-win-shell-path-');
    expect(resolveWindowsPowerShellExecutable({ PATH: dir })).toBe('powershell.exe');
    const pwsh = join(dir, 'pwsh.exe');
    writeFileSync(pwsh, '', 'utf8');
    expect(resolveWindowsPowerShellExecutable({ PATH: dir })).toBe(pwsh);
    expect(WINDOWS_EXCLUDED_SHELL_TOOLS).toContain('builtin:write_powershell');
  });

  it('enforces permissionGuard before spawning, passes windowsHide: true, and returns stdout/stderr cleanly', async () => {
    const ws = makeTempDir('factory-win-shell-ws-');
    mkdirSync(join(ws, 'src'), { recursive: true });
    const decisions: unknown[] = [];
    const permissionGuard = createPermissionGuard(ws, { onDecision: (d) => decisions.push(d) });
    const spawnCalls: Array<{ cmd: string; args: readonly string[]; opts: Record<string, unknown> }> = [];
    const fakeChild = createFakeChild();
    const spawnFn = vi.fn((cmd: string, args: readonly string[], opts: Record<string, unknown>) => {
      spawnCalls.push({ cmd, args, opts });
      return fakeChild as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const tool = createWindowsHeadlessPowerShellTool({
      workspacePath: ws,
      env: { PATH: 'C:\\Windows\\System32' },
      permissionGuard,
      shellExecutable: 'powershell.exe',
      spawnFn,
    });

    // Empty command rejected without spawning
    expect(await tool.handler({ command: '   ' })).toMatchObject({ resultType: 'failure' });
    expect(spawnCalls).toHaveLength(0);

    // Policy-denied command (git push) returns 'denied', records decision, and never spawns
    const denied = await tool.handler({ command: 'git push origin main' }, { toolCallId: 'tc-deny' });
    expect(denied.resultType).toBe('denied');
    expect(spawnCalls).toHaveLength(0);
    expect(decisions).toContainEqual(expect.objectContaining({ kind: 'shell', decision: 'reject', toolCallId: 'tc-deny' }));

    // Allowed command spawns headlessly with windowsHide: true and shell: false
    const pending = tool.handler({ command: 'Write-Output 42' }, { toolCallId: 'tc-ok' });
    fakeChild.stdout.emit('data', Buffer.from('42\n'));
    fakeChild.emit('close', 0);
    expect(await pending).toEqual({ resultType: 'success', textResultForLlm: '42' });
    expect(spawnCalls[0]).toMatchObject({
      cmd: 'powershell.exe',
      args: ['-NoProfile', '-NoLogo', '-NonInteractive', '-Command', 'Write-Output 42'],
      opts: {
        cwd: ws,
        windowsHide: true,
        shell: false,
        env: expect.objectContaining({
          PATHEXT: expect.stringContaining('.EXE'),
          ComSpec: expect.stringContaining('cmd.exe'),
          GIT_PAGER: 'cat',
          PAGER: 'cat',
          GIT_TERMINAL_PROMPT: '0',
        }),
      },
    });
  });

  it('handles non-zero exit, output truncation, timeout, abort, and spawn errors', async () => {
    const ws = makeTempDir('factory-win-shell-edge-');
    const permissionGuard = createPermissionGuard(ws);
    const children: ReturnType<typeof createFakeChild>[] = [];
    const spawnFn = vi.fn((cmd: string) => {
      if (cmd === 'taskkill.exe') return new EventEmitter() as unknown as ChildProcess;
      const child = createFakeChild();
      children.push(child);
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    const sessionAbort = new AbortController();
    const tool = createWindowsHeadlessPowerShellTool({
      workspacePath: ws,
      env: {},
      permissionGuard,
      signal: sessionAbort.signal,
      shellExecutable: 'powershell.exe',
      defaultTimeoutMs: 50,
      maxOutputBytes: 16,
      spawnFn,
    });

    // 1. Non-zero exit + output truncation
    const failRun = tool.handler({ command: 'exit 2' });
    children[0]!.stderr.emit('data', Buffer.from('0123456789abcdef_overflow'));
    children[0]!.emit('close', 2);
    const failRes = await failRun;
    expect(failRes.resultType).toBe('failure');
    expect(failRes.textResultForLlm).toContain('[output truncated]');
    expect(failRes.textResultForLlm).toContain('code 2');

    // 2. Spawn error
    const errRun = tool.handler({ command: 'echo hi' });
    children[1]!.emit('error', new Error('ENOENT'));
    expect(await errRun).toMatchObject({ resultType: 'failure', error: 'ENOENT' });

    // 3. Timeout with partial output kills process and returns resultType: 'timeout'
    const timeoutRun = tool.handler({ command: 'Start-Sleep 5', timeout_ms: 1_000 });
    children[2]!.emit('close', 0);
    expect(await timeoutRun).toEqual({ resultType: 'success', textResultForLlm: '(no output)' });

    const shortTimeoutRun = tool.handler({ command: 'Start-Sleep 5' });
    children[3]!.stdout.emit('data', 'partial');
    await vi.waitFor(() => expect(children[3]!.kill).toHaveBeenCalled());
    children[3]!.emit('close', 1);
    const shortTimeoutRes = await shortTimeoutRun;
    expect(shortTimeoutRes).toMatchObject({ resultType: 'timeout' });
    expect(shortTimeoutRes.textResultForLlm).toContain('partial');

    // 4. Per-invocation abort signal kills active process (with partial output), and pre-aborted session signal rejects without spawning
    const callAbort = new AbortController();
    const callAbortRun = tool.handler({ command: 'Start-Sleep 5', initial_wait: 10 }, { signal: callAbort.signal });
    children[4]!.stdout.emit('data', 'aborted-out');
    callAbort.abort();
    await vi.waitFor(() => expect(children[4]!.kill).toHaveBeenCalled());
    children[4]!.emit('close', null);
    const callAbortRes = await callAbortRun;
    expect(callAbortRes.resultType).toBe('failure');
    expect(callAbortRes.textResultForLlm).toContain('aborted-out');

    sessionAbort.abort();
    const preAborted = await tool.handler({ command: 'echo nope' });
    expect(preAborted.resultType).toBe('failure');
    expect(children).toHaveLength(5);
  });

  it('executes nested cmd.exe headlessly on the invisible Win32 desktop when running on win32', async () => {
    if (process.platform !== 'win32') return;
    const ws = makeTempDir('factory-win-hidden-desk-');
    const permissionGuard = createPermissionGuard(ws);
    const tool = createWindowsHeadlessPowerShellTool({
      workspacePath: ws,
      env: { PATH: process.env['PATH'], SystemRoot: process.env['SystemRoot'] },
      permissionGuard,
      defaultTimeoutMs: 15_000,
    });

    const result = await tool.handler({ command: 'cmd.exe /d /s /c echo HIDDEN_DESKTOP_OK' });
    expect(result.resultType).toBe('success');
    expect(result.textResultForLlm).toContain('HIDDEN_DESKTOP_OK');

    const failResult = await tool.handler({ command: 'Write-Output "ERR_LINE"; exit 3' });
    expect(failResult.resultType).toBe('failure');
    expect(failResult.textResultForLlm).toContain('ERR_LINE');
    expect(failResult.textResultForLlm).toContain('code 3');
  });

  it('maps every hidden-desktop result variant and fallback path cross-platform', async () => {
    const ws = makeTempDir('factory-win-hidden-mock-');
    const permissionGuard = createPermissionGuard(ws);
    const results: Array<Awaited<ReturnType<typeof import('./windows-hidden-desktop.js').runOnWindowsHiddenDesktop>>> = [
      { exitCode: null, output: '', truncated: false, timedOut: false, aborted: false, error: 'CreateProcessW failed' },
      { exitCode: 1, output: 'part', truncated: true, timedOut: true, aborted: false },
      { exitCode: 1, output: '', truncated: false, timedOut: true, aborted: false },
      { exitCode: 1, output: 'ab-out', truncated: false, timedOut: false, aborted: true },
      { exitCode: 1, output: '', truncated: false, timedOut: false, aborted: true },
      { exitCode: 0, output: '', truncated: false, timedOut: false, aborted: false },
      { exitCode: 0, output: 'ok-out', truncated: false, timedOut: false, aborted: false },
      { exitCode: null, output: '', truncated: false, timedOut: false, aborted: false },
      { exitCode: 7, output: 'bad', truncated: false, timedOut: false, aborted: false },
    ];

    vi.resetModules();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    vi.doMock('./windows-hidden-desktop.js', () => ({
      runOnWindowsHiddenDesktop: vi.fn(async () => results.shift() ?? null),
    }));
    try {
      const mod = await import('./windows-shell-tool.js');
      const tool = mod.createWindowsHeadlessPowerShellTool({
        workspacePath: ws,
        env: { Path: `"" ; ${ws}` },
        permissionGuard,
        shellExecutable: 'powershell.exe',
        defaultTimeoutMs: 5_000,
      });

      expect(await tool.handler({ command: 'echo 1' })).toMatchObject({ resultType: 'failure', error: 'CreateProcessW failed' });
      expect((await tool.handler({ command: 'echo 2' })).textResultForLlm).toContain('[output truncated]');
      expect(await tool.handler({ command: 'echo 3' })).toMatchObject({ resultType: 'timeout', textResultForLlm: 'Command timed out after 5000ms.' });
      expect(await tool.handler({ command: 'echo 4' })).toMatchObject({ resultType: 'failure', textResultForLlm: 'ab-out\nCommand aborted.' });
      expect(await tool.handler({ command: 'echo 5' })).toMatchObject({ resultType: 'failure', textResultForLlm: 'Command aborted.' });
      expect(await tool.handler({ command: 'echo 6' })).toEqual({ resultType: 'success', textResultForLlm: '(no output)' });
      expect(await tool.handler({ command: 'echo 7' })).toEqual({ resultType: 'success', textResultForLlm: 'ok-out' });
      expect(await tool.handler({ command: 'echo 8' })).toMatchObject({ resultType: 'failure', error: 'Command exited with code unknown.' });
      expect(await tool.handler({ command: 'echo 9' })).toMatchObject({ resultType: 'failure', textResultForLlm: 'bad\nCommand exited with code 7.' });
    } finally {
      vi.restoreAllMocks();
      vi.doUnmock('./windows-hidden-desktop.js');
      vi.resetModules();
    }
  });

  it('handles taskkill spawn throw and child.kill throw cleanly on win32 abort', async () => {
    const ws = makeTempDir('factory-win-kill-');
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const child = createFakeChild();
    child.kill.mockImplementation(() => { throw new Error('already exited'); });
    const spawnFn = vi.fn((cmd: string) => {
      if (cmd === 'taskkill.exe') throw new Error('no taskkill');
      return child as unknown as ChildProcess;
    }) as unknown as typeof spawn;

    try {
      const tool = createWindowsHeadlessPowerShellTool({
        workspacePath: ws,
        env: {},
        permissionGuard: createPermissionGuard(ws),
        shellExecutable: 'powershell.exe',
        spawnFn,
      });
      const ac = new AbortController();
      const pending = tool.handler({ command: 'Start-Sleep 5' }, { signal: ac.signal });
      ac.abort();
      child.emit('close', null);
      expect(await pending).toMatchObject({ resultType: 'failure', error: 'Command aborted.' });
    } finally {
      vi.restoreAllMocks();
    }
  });
});
