import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { ApiFailure } from '../../../core/http/problems.js';

const nullFile = process.platform === 'win32' ? 'NUL' : '/dev/null';

export class LocalGitFailure extends ApiFailure {
  readonly exitCode: number | undefined;
  readonly exceededLimit: boolean;
  readonly refused: boolean;

  constructor(code: unknown, refused = false) {
    super('LOCAL_GIT_UNAVAILABLE');
    this.exitCode = typeof code === 'number' ? code : undefined;
    this.exceededLimit = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    this.refused = refused;
  }
}

interface GitOptions {
  bare?: boolean;
  alternateObjects?: string;
  githubToken?: string;
  input?: Uint8Array | string;
  verifyPrepared?: () => void;
  index?: string;
  limit?: number;
  signal?: AbortSignal;
}

/** File-only unless the connector supplies per-process GitHub authorization. */
function command(args: readonly string[], options: GitOptions) {
  const env: NodeJS.ProcessEnv = {
    GIT_ALLOW_PROTOCOL: options.githubToken ? 'https' : 'file',
    GIT_CONFIG_GLOBAL: nullFile,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    ...(options.alternateObjects && { GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(options.alternateObjects) }),
    GIT_AUTHOR_NAME: 'Software Factory',
    GIT_AUTHOR_EMAIL: 'factory@localhost.invalid',
    GIT_COMMITTER_NAME: 'Software Factory',
    GIT_COMMITTER_EMAIL: 'factory@localhost.invalid',
    ...(options.index && { GIT_INDEX_FILE: options.index }),
  };
  if (options.githubToken) {
    env['GIT_CONFIG_COUNT'] = '1';
    env['GIT_CONFIG_KEY_0'] = 'http.https://github.com/.extraHeader';
    env['GIT_CONFIG_VALUE_0'] = `Authorization: Basic ${Buffer.from(`x-access-token:${options.githubToken}`).toString('base64')}`;
  }
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return { env, argv: [
    '--no-pager', ...(options.bare ? ['--git-dir=.'] : []),
    ...(process.platform === 'win32' ? ['-c', 'core.longpaths=true'] : []),
    '-c', `core.hooksPath=${nullFile}`, '-c', 'core.fsmonitor=false',
    '-c', 'http.followRedirects=false', '-c', 'credential.helper=',
    '-c', 'submodule.recurse=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args,
  ] };
}

/** Stream tree metadata so callers can keep counting without buffering an oversized listing. */
export function streamTree(cwd: string, oid: string, bare: boolean, signal: AbortSignal, consume: (chunk: Buffer) => void) {
  signal.throwIfAborted();
  const { argv, env } = command(['ls-tree', '-rlz', oid], { bare });
  return new Promise<void>((resolve, reject) => {
    const child = spawn('git', argv, { cwd, env, signal, timeout: 60_000, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const failed = () => reject(signal.aborted ? signal.reason : new LocalGitFailure(undefined));
    child.on('error', failed);
    child.stdout.on('error', failed);
    child.on('close', code => code === 0 ? resolve() : reject(new LocalGitFailure(code)));
    child.stdout.on('data', (chunk: Buffer) => {
      try { consume(chunk); } catch (error) {
        child.kill();
        reject(error);
      }
    });
  });
}

/** Never expose process errors. */
export function gitBytes(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<Buffer> {
  const { argv, env } = command(args, options);
  return new Promise((resolve, reject) => {
    const { verifyPrepared } = options;
    let refusal: unknown;
    const child = execFile('git', argv, {
      cwd, env, encoding: 'buffer', windowsHide: true, timeout: options.githubToken ? 120_000 : 60_000,
      maxBuffer: options.limit ?? 4 * 1024 * 1024,
      ...(options.signal && { signal: options.signal }),
    }, (err, bytes) => {
      if (refusal) reject(refusal);
      else if (err || (verifyPrepared && !bytes.toString('ascii').includes('commit: ok'))) {
        const refused = args[0] === 'push' && /^!\t[^\t]+\t\[(?:remote )?rejected\]/mu.test(bytes.toString());
        reject(new LocalGitFailure(err?.code, refused));
      }
      else resolve(bytes);
    });
    child.stdin?.on('error', () => reject(new LocalGitFailure(undefined)));
    if (verifyPrepared && child.stdout && child.stdin) {
      const input = child.stdin;
      createInterface({ input: child.stdout }).on('line', (line) => {
        if (line !== 'prepare: ok') return;
        try {
          verifyPrepared();
          input.end('commit\0');
        } catch (error) {
          refusal = error;
          input.end('abort\0');
        }
      });
      input.write(options.input);
    } else child.stdin?.end(options.input);
  });
}

/** Reads one Git value or a list of ref names; use gitBytes for repository content. */
export async function gitText(cwd: string, args: readonly string[], options?: GitOptions): Promise<string> {
  return (await gitBytes(cwd, args, options)).toString('utf8').replace(/\r?\n$/, '');
}

/** Never discover a parent checkout if the disposable bare store is incomplete. */
export function bareText(dir: string, args: readonly string[], options?: GitOptions) {
  return gitText(dir, args, { ...options, bare: true });
}
