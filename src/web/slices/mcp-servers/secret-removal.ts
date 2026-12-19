import type { McpServerDetail, McpServerRow, SecretStatus } from '../../../shared/slices/mcp-servers/schemas.js';
import type { ShellPorts } from '../../shell/context.js';

export const REVIEW_SERVER = 'Review the updated server first.';

type CurrentServer = () => McpServerDetail | undefined;

function targetLabel(server: McpServerRow): string {
  // A local target includes the entire command line. Only a remote origin is displayable.
  if (server.transport === 'local') return 'local stdio';
  const url = URL.parse(server.target);
  return url?.protocol === 'https:' ? url.origin : 'remote target unavailable';
}

function affectedSettings({ server, versions }: McpServerDetail, secret: SecretStatus): string {
  if (secret.referenced === false) return 'Not referenced by the latest settings.';
  const settings = versions.find((entry) => entry.version === server.latestVersion)?.settings;
  const reference = `\${${secret.name}}`;
  const keys: string[] = [];
  let hasHiddenReferences = false;
  if (settings && 'args' in settings) {
    settings.args.forEach((arg, i) => { if (arg.includes(reference)) keys.push(`args[${i}]`); });
  }
  if (settings && ('headers' in settings || 'env' in settings)) {
    const section = 'headers' in settings ? 'headers' : 'env';
    const entries = 'headers' in settings ? settings.headers : settings.env;
    for (const [key, value] of Object.entries(entries)) {
      if (!value.includes(reference)) continue;
      if (/^[\w.-]+$/.test(key)) keys.push(`${section}.${key}`);
      else hasHiddenReferences = true;
    }
  }
  if (!keys.length) return 'Setting references unavailable.';
  const notice = hasHiddenReferences ? ' Additional references are unavailable.' : '';
  return `Affected settings: ${keys.join(', ')}.${notice}`;
}

/** Bind consent to observed metadata, not the settings or the contents of the vault. */
export function secretRemovalGuard(shell: ShellPorts, current: CurrentServer, name: string, signal: AbortSignal) {
  const owner = shell.drafts;
  const access = shell.accessVersion;
  const detail = current();
  const secret = detail?.secrets.find((item) => item.name === name);
  if (signal.aborted || detail?.server.origin !== 'owner' || !secret || secret.state === 'unset') return;
  const { id, name: serverName, target, transport, latestVersion, updatedAt, archived } = detail.server;
  const { state, referenced, confirmedTarget, changedAt } = secret;
  const valid = () => {
    if (signal.aborted || shell.drafts !== owner || shell.accessVersion !== access) return false;
    const next = current();
    const server = next?.server;
    const status = next?.secrets.find((item) => item.name === name);
    return server?.id === id && server.name === serverName && server.origin === 'owner' && server.target === target
      && server.transport === transport && server.latestVersion === latestVersion && server.updatedAt === updatedAt
      && server.archived === archived && status?.state === state && status.referenced === referenced
      && status.confirmedTarget === confirmedTarget && status.changedAt === changedAt;
  };
  return { detail, secret, valid };
}

/** Ask the owner to remove one named reference and reject a stale answer. */
export async function confirmSecretRemoval(
  shell: ShellPorts, current: CurrentServer, name: string, signal: AbortSignal,
): Promise<'cancel' | 'changed' | 'confirmed'> {
  const review = secretRemovalGuard(shell, current, name, signal);
  if (!review) return 'changed';
  const { detail, secret, valid } = review;
  const { server } = detail;
  const yes = await shell.confirm?.({
    title: 'Remove secret?',
    message: `This permanently removes ${name} from the vault for ${server.name} (${targetLabel(server)}, v${server.latestVersion}).`,
    detail: affectedSettings(detail, secret),
    tone: 'danger', confirmLabel: 'Remove secret',
  });
  if (!yes) return 'cancel';
  return valid() ? 'confirmed' : 'changed';
}
