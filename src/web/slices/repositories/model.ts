import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import type { ConfirmRequest } from '../../shell/feedback/confirm.svelte.js';

export function connectionBinding(connection: ConnectionItemDto | undefined) {
  if (!connection) return;
  const { id, repoId, name, provider, host, repositoryUrl, accountLabel, state, access } = connection;
  return JSON.stringify([id, repoId, connection.generation, name, provider, host, repositoryUrl, accountLabel, state, access,
    'repositoryId' in connection && connection.repositoryId, 'targetBranch' in connection && connection.targetBranch]);
}

export function disconnectRequest(connection: ConnectionItemDto): ConfirmRequest {
  const detail = connection.provider === 'local_git'
    ? ['Classic Git', 'targetBranch' in connection && connection.targetBranch, 'repositoryId' in connection && connection.repositoryId]
      .filter(Boolean).join(' · ')
    : `${connection.accountLabel} · ${connection.repositoryUrl}`;
  return {
    title: 'Disconnect repository?',
    message: `The factory will lose access to ${connection.name}. You may lose unsaved drafts for this repository.`,
    detail, cancelLabel: 'Keep connected', confirmLabel: 'Disconnect', tone: 'danger',
  };
}

export function connectionStatus(connection: ConnectionItemDto) {
  if ('disconnected' in connection && connection.disconnected) return 'Disconnected';
  if (connection.access === 'denied') return 'Access denied';
  if (connection.state !== 'connected') return 'Needs authorization';
  return connection.access === 'unchecked' ? 'Access unchecked' : 'Connected';
}

export function repositoryTabs(connection: ConnectionItemDto | undefined) {
  const tabs = [{ id: 'connection', label: 'Connection' }];
  if (!connection || connection.state !== 'connected' || connection.access === 'denied' ||
    (connection.provider !== 'github' && connection.provider !== 'local_git')) return tabs;
  tabs.push({ id: 'artifact-branch', label: 'Artifact branch' });
  if (connection.provider === 'github' && connection.host === 'github.com' && connection.generation) {
    tabs.push({ id: 'local-copy', label: 'Local copy' });
  }
  tabs.push({ id: 'information', label: 'Information' });
  return tabs;
}
