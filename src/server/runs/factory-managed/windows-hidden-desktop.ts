import { addAbortListener } from 'node:events';

export interface HiddenDesktopRunResult {
  exitCode: number | null;
  output: string;
  truncated: boolean;
  timedOut: boolean;
  aborted: boolean;
  error?: string;
}

interface KoffiBindings {
  desktopFullName: string;
  saSize: number;
  siSize: number;
  CreatePipe: (outRead: unknown[], outWrite: unknown[], sa: Record<string, unknown>, size: number) => number;
  SetHandleInformation: (handle: unknown, mask: number, flags: number) => number;
  CreateFileW: (
    name: string,
    access: number,
    share: number,
    sa: Record<string, unknown>,
    disp: number,
    flags: number,
    tmpl: unknown,
  ) => unknown;
  CreateJobObjectW: (sa: unknown, name: string | null) => unknown;
  SetInformationJobObject: (job: unknown, infoClass: number, info: Buffer, length: number) => number;
  AssignProcessToJobObject: (job: unknown, proc: unknown) => number;
  TerminateJobObject: (job: unknown, exitCode: number) => number;
  CreateProcessW: (
    appName: string | null,
    cmdLine: string,
    procAttrs: unknown,
    threadAttrs: unknown,
    inheritHandles: number,
    creationFlags: number,
    envBlock: Buffer,
    cwd: string,
    si: Record<string, unknown>,
    pi: Record<string, unknown>,
  ) => number;
  ResumeThread: (thread: unknown) => number;
  ReadFileAsync: (handle: unknown, buf: Buffer, toRead: number) => Promise<{ ok: boolean; bytesRead: number }>;
  WaitForSingleObjectAsync: (handle: unknown, ms: number) => Promise<number>;
  GetExitCodeProcess: (handle: unknown, outCode: number[]) => number;
  TerminateProcess: (handle: unknown, code: number) => number;
  CloseHandle: (handle: unknown) => number;
  GetLastError: () => number;
}

const DESKTOP_NAME = 'SoftwareFactoryHeadless';
const GENERIC_ALL = 0x10000000;
const GENERIC_READ = 0x80000000;
const FILE_SHARE_RW = 0x00000003;
const OPEN_EXISTING = 3;
const FILE_ATTRIBUTE_NORMAL = 0x80;
const HANDLE_FLAG_INHERIT = 1;
const STARTF_USESHOWWINDOW = 0x00000001;
const STARTF_USESTDHANDLES = 0x00000100;
const SW_HIDE = 0;
const CREATE_SUSPENDED = 0x00000004;
const CREATE_UNICODE_ENVIRONMENT = 0x00000400;
const CREATE_NO_WINDOW = 0x08000000;
const JOB_OBJECT_EXTENDED_LIMIT_INFO = 9;
const JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x00002000;
const INFINITE = 0xffffffff;

let cachedBindingsPromise: Promise<KoffiBindings | null> | null = null;

function buildUnicodeEnvBlock(env: NodeJS.ProcessEnv): Buffer {
  const entries = Object.entries(env)
    .filter((pair): pair is [string, string] => typeof pair[1] === 'string')
    .sort(([a], [b]) => a.toUpperCase().localeCompare(b.toUpperCase()));
  const text = entries.map(([k, v]) => `${k}=${v}\0`).join('') + '\0';
  return Buffer.from(text, 'utf16le');
}

function quoteWinArg(arg: string): string {
  if (arg.length > 0 && !/[\s"]/u.test(arg)) return arg;
  let escaped = '"';
  let backslashes = 0;
  for (const ch of arg) {
    if (ch === '\\') {
      backslashes += 1;
    } else if (ch === '"') {
      escaped += '\\'.repeat(backslashes * 2 + 1) + '"';
      backslashes = 0;
    } else {
      escaped += '\\'.repeat(backslashes) + ch;
      backslashes = 0;
    }
  }
  escaped += '\\'.repeat(backslashes * 2) + '"';
  return escaped;
}

async function loadBindings(): Promise<KoffiBindings | null> {
  if (process.platform !== 'win32') return null;
  if (cachedBindingsPromise) return cachedBindingsPromise;

  cachedBindingsPromise = (async () => {
    try {
      const moduleName: string = 'koffi';
      const mod = (await import(moduleName)) as { default?: Record<string, unknown> } & Record<string, unknown>;
      const koffi = (mod.default ?? mod) as {
        load(dll: string): { func(sig: string): (...args: unknown[]) => unknown };
        struct(name: string, fields: Record<string, string>): unknown;
        sizeof(type: unknown): number;
      };

      const user32 = koffi.load('user32.dll');
      const kernel32 = koffi.load('kernel32.dll');

      const SECURITY_ATTRIBUTES = koffi.struct('SF_SECURITY_ATTRIBUTES', {
        nLength: 'uint32',
        lpSecurityDescriptor: 'void*',
        bInheritHandle: 'int32',
      });
      const STARTUPINFOW = koffi.struct('SF_STARTUPINFOW', {
        cb: 'uint32',
        lpReserved: 'str16',
        lpDesktop: 'str16',
        lpTitle: 'str16',
        dwX: 'uint32',
        dwY: 'uint32',
        dwXSize: 'uint32',
        dwYSize: 'uint32',
        dwXCountChars: 'uint32',
        dwYCountChars: 'uint32',
        dwFillAttribute: 'uint32',
        dwFlags: 'uint32',
        wShowWindow: 'uint16',
        cbReserved2: 'uint16',
        lpReserved2: 'void*',
        hStdInput: 'void*',
        hStdOutput: 'void*',
        hStdError: 'void*',
      });
      koffi.struct('SF_PROCESS_INFORMATION', {
        hProcess: 'void*',
        hThread: 'void*',
        dwProcessId: 'uint32',
        dwThreadId: 'uint32',
      });

      const CreateDesktopW = user32.func(
        'void* __stdcall CreateDesktopW(str16, str16, void*, uint32, uint32, void*)',
      );
      const hDesktop = CreateDesktopW(DESKTOP_NAME, null, null, 0, GENERIC_ALL, null);
      if (!hDesktop) return null;

      const ReadFileRaw = kernel32.func(
        'int32 __stdcall ReadFile(void*, _Out_ uint8*, uint32, _Out_ uint32*, void*)',
      ) as unknown as {
        async(
          handle: unknown,
          buf: Buffer,
          len: number,
          outBytes: number[],
          overlapped: null,
          cb: (err: unknown, res: number) => void,
        ): void;
      };
      const WaitRaw = kernel32.func(
        'uint32 __stdcall WaitForSingleObject(void*, uint32)',
      ) as unknown as {
        async(handle: unknown, ms: number, cb: (err: unknown, res: number) => void): void;
      };

      return {
        desktopFullName: `WinSta0\\${DESKTOP_NAME}`,
        saSize: koffi.sizeof(SECURITY_ATTRIBUTES),
        siSize: koffi.sizeof(STARTUPINFOW),
        CreatePipe: kernel32.func(
          'int32 __stdcall CreatePipe(_Out_ void**, _Out_ void**, SF_SECURITY_ATTRIBUTES*, uint32)',
        ) as KoffiBindings['CreatePipe'],
        SetHandleInformation: kernel32.func(
          'int32 __stdcall SetHandleInformation(void*, uint32, uint32)',
        ) as KoffiBindings['SetHandleInformation'],
        CreateFileW: kernel32.func(
          'void* __stdcall CreateFileW(str16, uint32, uint32, SF_SECURITY_ATTRIBUTES*, uint32, uint32, void*)',
        ) as KoffiBindings['CreateFileW'],
        CreateJobObjectW: kernel32.func(
          'void* __stdcall CreateJobObjectW(void*, str16)',
        ) as KoffiBindings['CreateJobObjectW'],
        SetInformationJobObject: kernel32.func(
          'int32 __stdcall SetInformationJobObject(void*, int32, uint8*, uint32)',
        ) as KoffiBindings['SetInformationJobObject'],
        AssignProcessToJobObject: kernel32.func(
          'int32 __stdcall AssignProcessToJobObject(void*, void*)',
        ) as KoffiBindings['AssignProcessToJobObject'],
        TerminateJobObject: kernel32.func(
          'int32 __stdcall TerminateJobObject(void*, uint32)',
        ) as KoffiBindings['TerminateJobObject'],
        CreateProcessW: kernel32.func(
          'int32 __stdcall CreateProcessW(str16, str16, void*, void*, int32, uint32, uint8*, str16, SF_STARTUPINFOW*, _Out_ SF_PROCESS_INFORMATION*)',
        ) as KoffiBindings['CreateProcessW'],
        ResumeThread: kernel32.func('uint32 __stdcall ResumeThread(void*)') as KoffiBindings['ResumeThread'],
        ReadFileAsync(handle, buf, toRead) {
          return new Promise((resolve) => {
            const outBytes = [0];
            ReadFileRaw.async(handle, buf, toRead, outBytes, null, (err, res) => {
              resolve({ ok: !err && res !== 0, bytesRead: outBytes[0] ?? 0 });
            });
          });
        },
        WaitForSingleObjectAsync(handle, ms) {
          return new Promise((resolve) => {
            WaitRaw.async(handle, ms, (_err, res) => resolve(res ?? 0));
          });
        },
        GetExitCodeProcess: kernel32.func(
          'int32 __stdcall GetExitCodeProcess(void*, _Out_ uint32*)',
        ) as KoffiBindings['GetExitCodeProcess'],
        TerminateProcess: kernel32.func(
          'int32 __stdcall TerminateProcess(void*, uint32)',
        ) as KoffiBindings['TerminateProcess'],
        CloseHandle: kernel32.func('int32 __stdcall CloseHandle(void*)') as KoffiBindings['CloseHandle'],
        GetLastError: kernel32.func('uint32 __stdcall GetLastError()') as KoffiBindings['GetLastError'],
      };
    } catch {
      return null;
    }
  })();

  return cachedBindingsPromise;
}

/**
 * Spawns a Windows process tree on an invisible off-screen Win32 desktop (`WinSta0\SoftwareFactoryHeadless`)
 * with redirected stdout/stderr pipes and a kill-on-close Job Object. Because Win32 inherits `lpDesktop`
 * across every child/grandchild (npm, cmd.exe, vitest, git, Start-Process), zero console or GUI windows
 * can ever appear on the user's interactive desktop.
 *
 * Returns `null` if hidden-desktop bindings are unavailable (e.g. non-Windows), allowing fallback to `spawn`.
 */
export async function runOnWindowsHiddenDesktop(options: {
  executable: string;
  args: readonly string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  maxOutputBytes: number;
  signals?: readonly (AbortSignal | undefined)[];
}): Promise<HiddenDesktopRunResult | null> {
  const win = await loadBindings();
  if (!win) return null;

  const sa = { nLength: win.saSize, lpSecurityDescriptor: null, bInheritHandle: 1 };
  const outRead = [null as unknown];
  const outWrite = [null as unknown];
  if (!win.CreatePipe(outRead, outWrite, sa, 0)) {
    return null;
  }
  win.SetHandleInformation(outRead[0], HANDLE_FLAG_INHERIT, 0);

  const hNull = win.CreateFileW(
    'NUL',
    GENERIC_READ,
    FILE_SHARE_RW,
    sa,
    OPEN_EXISTING,
    FILE_ATTRIBUTE_NORMAL,
    null,
  );

  // JOBOBJECT_EXTENDED_LIMIT_INFORMATION on x64 is 144 bytes; BasicLimitInformation.LimitFlags sits at offset 16.
  const hJob = win.CreateJobObjectW(null, null);
  if (hJob) {
    const jobInfo = Buffer.alloc(144);
    jobInfo.writeUInt32LE(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE, 16);
    win.SetInformationJobObject(hJob, JOB_OBJECT_EXTENDED_LIMIT_INFO, jobInfo, jobInfo.length);
  }

  const si = {
    cb: win.siSize,
    lpReserved: null,
    lpDesktop: win.desktopFullName,
    lpTitle: null,
    dwX: 0,
    dwY: 0,
    dwXSize: 0,
    dwYSize: 0,
    dwXCountChars: 0,
    dwYCountChars: 0,
    dwFillAttribute: 0,
    dwFlags: STARTF_USESHOWWINDOW | STARTF_USESTDHANDLES,
    wShowWindow: SW_HIDE,
    cbReserved2: 0,
    lpReserved2: null,
    hStdInput: hNull,
    hStdOutput: outWrite[0],
    hStdError: outWrite[0],
  };

  const pi: Record<string, unknown> = {};
  const commandLine = [quoteWinArg(options.executable), ...options.args.map(quoteWinArg)].join(' ');
  const envBlock = buildUnicodeEnvBlock(options.env);

  const created = win.CreateProcessW(
    null,
    commandLine,
    null,
    null,
    1,
    CREATE_NO_WINDOW | CREATE_UNICODE_ENVIRONMENT | CREATE_SUSPENDED,
    envBlock,
    options.cwd,
    si,
    pi,
  );

  // Close child-side write/null handles in the parent immediately so ReadFile reaches EOF when the tree exits.
  win.CloseHandle(outWrite[0]);
  if (hNull) win.CloseHandle(hNull);

  if (!created) {
    const errCode = win.GetLastError();
    win.CloseHandle(outRead[0]);
    if (hJob) win.CloseHandle(hJob);
    return {
      exitCode: null,
      output: '',
      truncated: false,
      timedOut: false,
      aborted: false,
      error: `CreateProcessW failed with Win32 error ${errCode}.`,
    };
  }

  const hProcess = pi['hProcess'];
  const hThread = pi['hThread'];

  if (hJob) {
    win.AssignProcessToJobObject(hJob, hProcess);
  }
  win.ResumeThread(hThread);

  let timedOut = false;
  let aborted = false;
  let terminated = false;

  const killTree = (): void => {
    if (terminated) return;
    terminated = true;
    if (hJob) {
      win.TerminateJobObject(hJob, 1);
    }
    win.TerminateProcess(hProcess, 1);
  };

  const abortHandles = (options.signals ?? [])
    .filter((sig): sig is AbortSignal => sig !== undefined)
    .map((sig) =>
      addAbortListener(sig, () => {
        aborted = true;
        killTree();
      }),
    );

  const timer = setTimeout(() => {
    timedOut = true;
    killTree();
  }, options.timeoutMs);

  let outputBytes = 0;
  let truncated = false;
  const chunks: string[] = [];

  try {
    const buf = Buffer.alloc(4096);
    while (true) {
      const { ok, bytesRead } = await win.ReadFileAsync(outRead[0], buf, buf.length);
      if (!ok || bytesRead === 0) break;
      if (truncated) continue;
      const slice = buf.subarray(0, bytesRead);
      if (outputBytes + slice.length > options.maxOutputBytes) {
        const remaining = Math.max(0, options.maxOutputBytes - outputBytes);
        if (remaining > 0) {
          chunks.push(slice.subarray(0, remaining).toString('utf8'));
        }
        truncated = true;
      } else {
        outputBytes += slice.length;
        chunks.push(slice.toString('utf8'));
      }
    }

    await win.WaitForSingleObjectAsync(hProcess, INFINITE);
    const codeOut = [0];
    const gotCode = win.GetExitCodeProcess(hProcess, codeOut);
    return {
      exitCode: gotCode ? (codeOut[0] ?? 0) : null,
      output: chunks.join('').trimEnd(),
      truncated,
      timedOut,
      aborted,
    };
  } finally {
    clearTimeout(timer);
    for (const h of abortHandles) h[Symbol.dispose]();
    // Explicitly terminate the job object before closing handles so any detached background child
    // processes (e.g. dev servers launched via Start-Process) cannot outlive the command or keep
    // workspace files locked after normal shell exit.
    if (hJob && !terminated) {
      win.TerminateJobObject(hJob, 0);
    }
    win.CloseHandle(outRead[0]);
    win.CloseHandle(hThread);
    win.CloseHandle(hProcess);
    if (hJob) win.CloseHandle(hJob);
  }
}
