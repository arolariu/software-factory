import type { BuildDto } from '../../shared/core/schemas.js';
import type { CopilotAccountsDto } from '../../shared/slices/identity/schemas.js';
import type { ConnectionsDto } from '../../shared/slices/repositories/schemas.js';
import { readOwner, readPortal } from './http/client.js';
import { beginRead } from './http/pending.js';

export function startSessionReads() {
  const owner = beginRead(readOwner);
  const accounts = beginRead((signal) => readPortal<CopilotAccountsDto>('/api/copilot/accounts', signal));
  const connections = beginRead((signal) => readPortal<ConnectionsDto>('/api/connections', signal));
  const build = beginRead((signal) => readPortal<BuildDto>('/api/build', signal));
  return {
    owner, accounts, connections, build,
    cancel() {
      owner.cancel();
      accounts.cancel();
      connections.cancel();
      build.cancel();
    },
  };
}

export type SessionReads = ReturnType<typeof startSessionReads>;
