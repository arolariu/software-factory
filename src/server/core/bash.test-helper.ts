import { existsSync } from 'node:fs';
import { join } from 'node:path';

/** The Bash that runs repository scripts. On Windows, `bash` on the path may be the subsystem for Linux, so use Git's. */
export const bash: string = (() => {
  if (process.platform !== 'win32') return 'bash';
  const git = join(process.env['ProgramFiles'] ?? 'C:\\Program Files', 'Git', 'bin', 'bash.exe');
  return existsSync(git) ? git : 'bash';
})();
