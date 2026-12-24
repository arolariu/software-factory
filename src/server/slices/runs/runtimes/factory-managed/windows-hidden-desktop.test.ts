import { afterEach, describe, expect, it, vi } from 'vitest';

interface FakeKoffiBehavior {
  desktopHandle?: unknown;
  createPipeOk?: number;
  createFileHandle?: unknown;
  createJobHandle?: unknown;
  createProcessOk?: number;
  lastError?: number;
  readChunks?: Array<{ ok: boolean; data?: string }>;
  waitDelayMs?: number;
  getExitCodeOk?: number;
  exitCode?: number;
  throwOnLoad?: boolean;
}

function makeFakeKoffi(behavior: FakeKoffiBehavior = {}) {
  const calls: string[] = [];
  let capturedCmdLine = '';
  let capturedEnvBlock: Buffer | null = null;
  let readIdx = 0;
  const chunks = behavior.readChunks ?? [{ ok: true, data: 'hello\n' }, { ok: false }];

  const kernel32Funcs: Record<string, unknown> = {
    CreatePipe: (outRead: unknown[], outWrite: unknown[]) => {
      calls.push('CreatePipe');
      if (behavior.createPipeOk === 0) return 0;
      outRead[0] = { handle: 'read' };
      outWrite[0] = { handle: 'write' };
      return 1;
    },
    SetHandleInformation: () => {
      calls.push('SetHandleInformation');
      return 1;
    },
    CreateFileW: () => {
      calls.push('CreateFileW');
      return behavior.createFileHandle === undefined ? { handle: 'nul' } : behavior.createFileHandle;
    },
    CreateJobObjectW: () => {
      calls.push('CreateJobObjectW');
      return behavior.createJobHandle === undefined ? { handle: 'job' } : behavior.createJobHandle;
    },
    SetInformationJobObject: () => {
      calls.push('SetInformationJobObject');
      return 1;
    },
    AssignProcessToJobObject: () => {
      calls.push('AssignProcessToJobObject');
      return 1;
    },
    TerminateJobObject: () => {
      calls.push('TerminateJobObject');
      return 1;
    },
    CreateProcessW: (
      _app: unknown,
      cmdLine: string,
      _pa: unknown,
      _ta: unknown,
      _inh: unknown,
      _flags: unknown,
      envBlock: Buffer,
      _cwd: unknown,
      _si: unknown,
      pi: Record<string, unknown>,
    ) => {
      calls.push('CreateProcessW');
      capturedCmdLine = cmdLine;
      capturedEnvBlock = envBlock;
      if (behavior.createProcessOk === 0) return 0;
      pi['hProcess'] = { handle: 'proc' };
      pi['hThread'] = { handle: 'thread' };
      return 1;
    },
    ResumeThread: () => {
      calls.push('ResumeThread');
      return 1;
    },
    ReadFile: Object.assign(() => 0, {
      async: (
        _h: unknown,
        buf: Buffer,
        _len: number,
        outBytes: number[],
        _ov: null,
        cb: (err: unknown, res: number) => void,
      ) => {
        const next = chunks[readIdx++];
        const deliver = () => {
          if (!next || !next.ok) {
            outBytes[0] = 0;
            cb(null, 0);
            return;
          }
          const src = Buffer.from(next.data ?? '', 'utf8');
          src.copy(buf, 0, 0, Math.min(src.length, buf.length));
          outBytes[0] = Math.min(src.length, buf.length);
          cb(null, 1);
        };
        if (behavior.waitDelayMs && readIdx === 1) {
          setTimeout(deliver, behavior.waitDelayMs);
        } else {
          queueMicrotask(deliver);
        }
      },
    }),
    WaitForSingleObject: Object.assign(() => 0, {
      async: (_h: unknown, _ms: number, cb: (err: unknown, res: number) => void) => {
        calls.push('WaitForSingleObject');
        queueMicrotask(() => cb(null, 0));
      },
    }),
    GetExitCodeProcess: (_h: unknown, outCode: number[]) => {
      calls.push('GetExitCodeProcess');
      if (behavior.getExitCodeOk === 0) return 0;
      outCode[0] = behavior.exitCode ?? 0;
      return 1;
    },
    TerminateProcess: () => {
      calls.push('TerminateProcess');
      return 1;
    },
    CloseHandle: () => {
      calls.push('CloseHandle');
      return 1;
    },
    GetLastError: () => behavior.lastError ?? 2,
  };

  const koffi = {
    load(dll: string) {
      if (behavior.throwOnLoad) throw new Error('koffi unavailable');
      return {
        func(sig: string) {
          if (dll === 'user32.dll') {
            return () => (behavior.desktopHandle === undefined ? { handle: 'desk' } : behavior.desktopHandle);
          }
          const match = /\b(\w+)\(/.exec(sig);
          const name = match?.[1] ?? '';
          return kernel32Funcs[name] as (...args: unknown[]) => unknown;
        },
      };
    },
    struct: () => ({}),
    sizeof: () => 64,
  };

  return {
    koffi,
    calls,
    getCmdLine: () => capturedCmdLine,
    getEnvBlock: () => capturedEnvBlock,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.doUnmock('koffi');
  vi.resetModules();
});

describe('runOnWindowsHiddenDesktop (cross-platform FFI unit tests)', () => {
  it('returns null on non-win32 platforms without loading koffi', async () => {
    vi.resetModules();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('linux');
    const { runOnWindowsHiddenDesktop } = await import('./windows-hidden-desktop.js');
    const result = await runOnWindowsHiddenDesktop({
      executable: 'powershell.exe',
      args: [],
      cwd: '/tmp',
      env: {},
      timeoutMs: 1_000,
      maxOutputBytes: 1024,
    });
    expect(result).toBeNull();
  });

  it('returns null when koffi fails to load or CreateDesktopW returns null', async () => {
    vi.resetModules();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const failing = makeFakeKoffi({ throwOnLoad: true });
    vi.doMock('koffi', () => ({ default: failing.koffi }));
    const mod1 = await import('./windows-hidden-desktop.js');
    expect(await mod1.runOnWindowsHiddenDesktop({
      executable: 'powershell.exe', args: [], cwd: 'C:\\ws', env: {}, timeoutMs: 1_000, maxOutputBytes: 1024,
    })).toBeNull();

    vi.resetModules();
    const noDesk = makeFakeKoffi({ desktopHandle: null });
    vi.doMock('koffi', () => ({ default: noDesk.koffi }));
    const mod2 = await import('./windows-hidden-desktop.js');
    expect(await mod2.runOnWindowsHiddenDesktop({
      executable: 'powershell.exe', args: [], cwd: 'C:\\ws', env: {}, timeoutMs: 1_000, maxOutputBytes: 1024,
    })).toBeNull();
  });

  it('returns null when CreatePipe fails and surfaces Win32 error when CreateProcessW fails', async () => {
    vi.resetModules();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const badPipe = makeFakeKoffi({ createPipeOk: 0 });
    vi.doMock('koffi', () => ({ default: badPipe.koffi }));
    const mod1 = await import('./windows-hidden-desktop.js');
    expect(await mod1.runOnWindowsHiddenDesktop({
      executable: 'powershell.exe', args: [], cwd: 'C:\\ws', env: {}, timeoutMs: 1_000, maxOutputBytes: 1024,
    })).toBeNull();

    vi.resetModules();
    const badProc = makeFakeKoffi({ createProcessOk: 0, lastError: 5 });
    vi.doMock('koffi', () => ({ default: badProc.koffi }));
    const mod2 = await import('./windows-hidden-desktop.js');
    expect(await mod2.runOnWindowsHiddenDesktop({
      executable: 'powershell.exe', args: [], cwd: 'C:\\ws', env: {}, timeoutMs: 1_000, maxOutputBytes: 1024,
    })).toEqual({
      exitCode: null,
      output: '',
      truncated: false,
      timedOut: false,
      aborted: false,
      error: 'CreateProcessW failed with Win32 error 5.',
    });
  });

  it('quotes Windows args, builds sorted UTF-16LE env, truncates output, and handles missing job/null handles', async () => {
    vi.resetModules();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const fake = makeFakeKoffi({
      createFileHandle: null,
      createJobHandle: null,
      readChunks: [
        { ok: true, data: 'hello ' },
        { ok: true, data: 'world-overflow' },
        { ok: true, data: 'ignored-after-truncate' },
        { ok: false },
      ],
      getExitCodeOk: 0,
    });
    vi.doMock('koffi', () => ({ default: fake.koffi }));
    const { runOnWindowsHiddenDesktop } = await import('./windows-hidden-desktop.js');

    const res = await runOnWindowsHiddenDesktop({
      executable: 'C:\\Program Files\\pwsh.exe',
      args: ['plain', '', 'has space', 'quote\\"end\\', 'a\\b'],
      cwd: 'C:\\ws',
      env: { Z_VAR: '2', a_var: '1', UNDEF: undefined },
      timeoutMs: 5_000,
      maxOutputBytes: 10,
    });

    expect(res).toEqual({
      exitCode: null,
      output: 'hello worl',
      truncated: true,
      timedOut: false,
      aborted: false,
    });
    expect(fake.getCmdLine()).toBe('"C:\\Program Files\\pwsh.exe" plain "" "has space" "quote\\\\\\"end\\\\" a\\b');
    expect(fake.getEnvBlock()?.toString('utf16le')).toBe('a_var=1\0Z_VAR=2\0\0');
    expect(fake.calls).not.toContain('AssignProcessToJobObject');
  });

  it('kills the Job Object and process on timeout and on AbortSignal without double-terminating', async () => {
    vi.resetModules();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const fake = makeFakeKoffi({
      waitDelayMs: 60,
      readChunks: [{ ok: true, data: 'partial\n' }, { ok: false }],
      exitCode: 1,
    });
    vi.doMock('koffi', () => ({ default: fake.koffi }));
    const { runOnWindowsHiddenDesktop } = await import('./windows-hidden-desktop.js');

    // 1. Timeout triggers killTree
    const timed = await runOnWindowsHiddenDesktop({
      executable: 'powershell.exe',
      args: ['-Command', 'sleep'],
      cwd: 'C:\\ws',
      env: { PATH: 'C:\\Windows' },
      timeoutMs: 15,
      maxOutputBytes: 1024,
    });
    expect(timed).toMatchObject({ exitCode: 1, timedOut: true, aborted: false, output: 'partial' });
    expect(fake.calls).toContain('TerminateJobObject');
    expect(fake.calls).toContain('TerminateProcess');

    // 2. Abort signal triggers killTree (and cached bindings are reused)
    const ac = new AbortController();
    const pending = runOnWindowsHiddenDesktop({
      executable: 'powershell.exe',
      args: ['-Command', 'sleep'],
      cwd: 'C:\\ws',
      env: {},
      timeoutMs: 5_000,
      maxOutputBytes: 1024,
      signals: [undefined, ac.signal],
    });
    ac.abort();
    const aborted = await pending;
    expect(aborted).toMatchObject({ aborted: true, timedOut: false });
  });

  it('terminates the Job Object before closing handles on normal shell exit so detached children cannot linger', async () => {
    vi.resetModules();
    vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
    const fake = makeFakeKoffi({
      readChunks: [{ ok: true, data: 'done\n' }, { ok: false }],
      exitCode: 0,
    });
    vi.doMock('koffi', () => ({ default: fake.koffi }));
    const { runOnWindowsHiddenDesktop } = await import('./windows-hidden-desktop.js');

    const result = await runOnWindowsHiddenDesktop({
      executable: 'powershell.exe',
      args: ['-Command', 'echo done'],
      cwd: 'C:\\ws',
      env: {},
      timeoutMs: 5_000,
      maxOutputBytes: 1024,
    });
    expect(result).toMatchObject({ exitCode: 0, output: 'done', timedOut: false, aborted: false });
    const termIdx = fake.calls.indexOf('TerminateJobObject');
    const lastCloseIdx = fake.calls.lastIndexOf('CloseHandle');
    expect(termIdx).toBeGreaterThan(-1);
    expect(termIdx).toBeLessThan(lastCloseIdx);
  });
});
