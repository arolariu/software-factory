import { execFile } from 'node:child_process';
import { createInterface } from 'node:readline';
import { ApiFailure } from '../../../core/http/problems.js';

const nullFile = process.platform === 'win32' ? 'NUL' : '/dev/null';

export class LocalGitFailure extends ApiFailure {
  readonly exitCode: number | undefined;
  readonly exceededLimit: boolean;

  constructor(code: unknown) {
    super('LOCAL_GIT_UNAVAILABLE');
    this.exitCode = typeof code === 'number' ? code : undefined;
    this.exceededLimit = code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
  }
}

interface GitOptions {
  input?: Uint8Array | string;
  verifyPrepared?: () => void;
  index?: string;
  limit?: number;
  signal?: AbortSignal;
}

/** Local Git transport only. Process errors can include absolute paths and private file contents. */
export function gitBytes(cwd: string, args: readonly string[], options: GitOptions = {}): Promise<Buffer> {
  const env: NodeJS.ProcessEnv = {
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_GLOBAL: nullFile,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_OPTIONAL_LOCKS: '0',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_NO_LAZY_FETCH: '1',
    GIT_AUTHOR_NAME: 'Software Factory',
    GIT_AUTHOR_EMAIL: 'factory@localhost.invalid',
    GIT_COMMITTER_NAME: 'Software Factory',
    GIT_COMMITTER_EMAIL: 'factory@localhost.invalid',
    ...(options.index && { GIT_INDEX_FILE: options.index }),
  };
  for (const key of ['PATH', 'PATHEXT', 'SystemRoot', 'ComSpec', 'TEMP', 'TMP']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  return new Promise((resolve, reject) => {
    const { verifyPrepared } = options;
    let refusal: unknown;
    const child = execFile('git', [
      '--no-pager', '-c', `core.hooksPath=${nullFile}`, '-c', 'core.fsmonitor=false',
      '-c', 'submodule.recurse=false', '-c', 'maintenance.auto=false', '-c', 'gc.auto=0', ...args,
    ], {
      cwd, env, encoding: 'buffer', windowsHide: true, timeout: 60_000,
      maxBuffer: options.limit ?? 4 * 1024 * 1024,
      ...(options.signal && { signal: options.signal }),
    }, (err, bytes) => {
      if (refusal) reject(refusal);
      else if (err || (verifyPrepared && !bytes.toString('ascii').includes('commit: ok'))) reject(new LocalGitFailure(err?.code));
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
