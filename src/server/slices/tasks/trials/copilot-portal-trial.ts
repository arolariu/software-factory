import { addAbortListener } from 'node:events';
import { mkdtempDisposableSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { startServer } from '../../../main.js';
import { inspectCatalogWithSdk } from '../../identity/copilot-catalog.js';
import { parseRepositoryAutoSyncPolicy } from '../../repositories/sync.js';
import { issueOperatorCode } from '../../settings/operator.js';
import { GITHUB_DECIMAL_ID_PATTERN } from '../constants.js';
import { cloudTrialOrigin } from '../github-cloud-admission.js';

/** CLI arguments and environment validated by {@link runPortalTrial}. */
export type PortalTrialInput = {
  terminal: boolean;
  clientId: string | undefined;
  publicOrigin: string;
  repositoryId: string | undefined;
  userId: string | undefined;
  env?: NodeJS.ProcessEnv;
};

/** Interactive operator I/O callbacks for {@link runPortalTrial}. */
export type PortalTrialIO = {
  confirm: (label: string) => Promise<string>;
  show: (details: { backend: string; origin: string; pairingCode: string }) => void;
  report: (message: string) => void;
};

const clientIdPattern = /^[A-Za-z0-9_.-]+$/;

/**
 * Resolves the compiled `dist/` artifact root (`4` parent directories above
 * `{dist,src}/server/slices/tasks/trials/copilot-portal-trial.{js,ts}`).
 */
export function defaultPortalTrialArtifactDir(moduleUrl: string | URL = import.meta.url): string {
  const tierRoot = fileURLToPath(new URL('../../../../', moduleUrl));
  return basename(tierRoot) === 'src' ? join(dirname(tierRoot), 'dist') : tierRoot;
}

/**
 * Starts an isolated loopback Software Factory server pinned to one operator-confirmed disposable
 * GitHub repository and prints its pairing code until `signal` aborts.
 */
export async function runPortalTrial(
  input: PortalTrialInput,
  io: PortalTrialIO,
  artifactDir: string,
  signal: AbortSignal,
): Promise<number> {
  const { terminal, clientId, publicOrigin, repositoryId, userId } = input;
  if (
    !terminal
    || !clientId
    || !clientIdPattern.test(clientId)
    || publicOrigin !== cloudTrialOrigin
    || !repositoryId
    || !GITHUB_DECIMAL_ID_PATTERN.test(repositoryId)
    || !userId
    || !GITHUB_DECIMAL_ID_PATTERN.test(userId)
  ) {
    io.report(
      'Use an interactive terminal, a public GitHub App Client ID, and the numeric repository and user IDs for one approved disposable repository.',
    );
    return 2;
  }
  const label = `${repositoryId}:${userId}`;
  if (signal.aborted || (await io.confirm(label).catch(() => '')) !== label || signal.aborted) {
    io.report('Portal trial cancelled before opening the listener.');
    return 2;
  }
  try {
    const repositoryAutoSync = parseRepositoryAutoSyncPolicy(input.env ?? process.env);
    using workspace = mkdtempDisposableSync(join(tmpdir(), 'factory-copilot-portal-trial-'));
    const server = await startServer({
      artifactDir,
      dataDir: workspace.path,
      port: 0,
      cloudTrial: { repoId: repositoryId, ownerId: userId },
      management: {
        publicOrigin,
        githubClientId: clientId,
        inspectCopilot: inspectCatalogWithSdk,
        repositoryAutoSync,
      },
    });
    try {
      if (!signal.aborted) {
        const { code } = issueOperatorCode(workspace.path, publicOrigin, terminal);
        const stopped = Promise.withResolvers<void>();
        const listener = addAbortListener(signal, () => stopped.resolve());
        try {
          io.show({ backend: server.address, origin: publicOrigin, pairingCode: code });
          await stopped.promise;
        } finally {
          listener[Symbol.dispose]();
        }
      }
    } finally {
      await server.close();
    }
    return 0;
  } catch {
    io.report('The isolated portal trial could not run. Check the build and local configuration.');
    return 1;
  }
}

if (import.meta.main) {
  const [, , repositoryId, userId] = process.argv;
  const abort = new AbortController();
  const stop = () => abort.abort();
  process.once('SIGINT', stop).once('SIGTERM', stop);
  try {
    process.exitCode = await runPortalTrial(
      {
        terminal: process.stdin.isTTY === true && process.stdout.isTTY === true,
        clientId: process.env['FACTORY_GITHUB_CLIENT_ID'],
        publicOrigin: cloudTrialOrigin,
        repositoryId: process.argv.length === 4 ? repositoryId : undefined,
        userId,
        env: process.env,
      },
      {
        report: (message) => {
          process.stderr.write(`${message}\n`);
        },
        show({ backend, origin, pairingCode }) {
          process.stdout.write(`Proxy ${origin} to ${backend} without changing the Host header.\n`);
          process.stdout.write(`Then visit ${origin}/setup. Pairing code: ${pairingCode}\n`);
        },
        async confirm(label) {
          const shell = createInterface({ input: process.stdin, output: process.stdout });
          try {
            return await shell.question(
              `This portal can request billable sessions. Type ${label} to confirm the repository is disposable and approved: `,
              { signal: abort.signal },
            );
          } finally {
            shell.close();
          }
        },
      },
      defaultPortalTrialArtifactDir(),
      abort.signal,
    );
  } finally {
    process.off('SIGINT', stop).off('SIGTERM', stop);
  }
}
