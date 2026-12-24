import { expect, it } from 'vitest';
import type { ConnectionItemDto } from '../../../shared/slices/repositories/schemas.js';
import { failedSyncTargets, mergeSync, syncDetails, type SyncConnectionsResult } from './scope-sync.js';

const repository = (id: string): ConnectionItemDto => ({
  id, repoId: `r-${id}`, name: `contoso/${id}`, provider: 'github', host: 'github.com', repositoryUrl: `https://github.com/contoso/${id}`,
  accountLabel: 'me', state: 'connected', access: 'checked',
});
type Outcome = SyncConnectionsResult['outcomes'][number];
const outcome = (id: string, patch: Partial<Outcome>): Outcome =>
  ({ connectionId: id, repoId: `r-${id}`, started: true, state: 'completed', problemCode: null, ...patch });
const result = (outcomes: Outcome[]): SyncConnectionsResult => ({ outcomes, successful: false, message: '' });

it('names each incomplete sync without repeating a provider problem', () => {
  const ids = ['done', 'refused', 'unconfirmed', 'pending', 'failed'];
  expect(syncDetails(ids.slice(0, 4).map(repository), result([
    outcome('done', {}),
    outcome('refused', { started: false, state: 'not_started', retryable: true, problemCode: 'SECRET_DETAIL' }),
    outcome('unconfirmed', { started: false, state: 'not_started' }),
    outcome('pending', { state: 'pending' }),
    outcome('failed', { state: 'failed', problemCode: 'SECRET_DETAIL' }),
  ])).split('\n')).toEqual([
    'contoso/done: Completed.', 'contoso/refused: Request refused.',
    'contoso/unconfirmed: Request not confirmed. Check the repository before syncing again.',
    'contoso/pending: Completion not yet confirmed.', 'Repository: Sync did not complete. Check repository access.',
  ]);
  expect(syncDetails([], { ...result([]), successful: true })).toBe('');
});

it('retries only confirmed failures of the same binding and keeps earlier successes in the merged result', () => {
  const [one, two] = [repository('one'), repository('two')];
  const first = result([outcome('one', {}), outcome('two', { state: 'failed' })]);
  expect(failedSyncTargets(first, [one, two])).toEqual([two]);
  expect(failedSyncTargets(first, [one, { ...two, repoId: 'replacement' }])).toEqual([]);
  expect(mergeSync(first, result([outcome('two', {})]))).toEqual({
    outcomes: [outcome('one', {}), outcome('two', {})], successful: true, message: 'Sync requested for 2 repositories.',
  });
});
