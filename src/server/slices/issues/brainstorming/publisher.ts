import type { Requester } from '../../../../shared/core/types.js';
import type { BrainstormCommandDto, BrainstormPublication } from '../../../../shared/slices/issues/brainstorm.js';
import type { DraftedIssueDto } from '../../../../shared/slices/issues/schemas.js';
import { ApiFailure } from '../../../core/http/problems.js';
import { recordSafeFailure } from '../../../core/telemetry/errors.js';
import type { LocalWorkItems } from '../../repo-connectors/module.js';
import type { IssueMutations } from '../mutations.js';
import { issueUpdateFingerprint } from '../updates-store.js';
import type { BoardBinding, BrainstormStore } from './store.js';

interface PublisherDeps {
  store: BrainstormStore;
  prepareCandidate(draft: DraftedIssueDto, provider: BoardBinding['provider']): DraftedIssueDto;
  publishHosted: IssueMutations['publishBrainstorm'];
  localItems(id: string, owner: Requester): LocalWorkItems | undefined;
  sync(owner: Requester, connectionId: string): void;
}

export function createBrainstormPublisher(deps: PublisherDeps) {
  const { store, publishHosted, prepareCandidate } = deps;
  const effects = store.publication;

  async function publish(binding: BoardBinding, id: string, command: BrainstormCommandDto) {
    const replay = store.replay(binding, id, command);
    if (replay) return replay;
    const { current } = store.read(binding, id);
    if (!current) throw new ApiFailure('BRAINSTORM_NO_CONSENSUS');
    const { title, body, labels } = current;
    const draft = { title, body, labels };
    const recheck = command.action === 'recheck';
    const receipt = store.command(binding, id, command);
    const intent = effects.pending(id);
    if (!intent || intent.version !== current.version) throw new ApiFailure('ISSUE_UPDATE_UNCERTAIN');
    const beforeDispatch = () => { effects.begin(id); };

    let result: BrainstormPublication;
    const owner = { id: binding.ownerId };
    try {
      if (!recheck && issueUpdateFingerprint(prepareCandidate(draft, binding.provider)) !== issueUpdateFingerprint(draft)) {
        throw new ApiFailure('BRAINSTORM_CHANGED');
      }
      if (binding.provider === 'local_git') {
        const local = deps.localItems(binding.connectionId, owner);
        if (!local) throw new ApiFailure('ACCESS_UNVERIFIED');
        const issue = recheck
          ? await local.confirmedCreation(intent.effectId)
          : await local.create({ ...draft, requestId: intent.effectId }, beforeDispatch);
        const unverified: BrainstormPublication['unverified'] = [];
        if (issue.title !== draft.title) unverified.push('title');
        // Recheck reads the current tracker row, which omits body and labels.
        if (recheck) unverified.push('body', 'labels');
        result = { key: issue.key, url: issue.url, missingLabels: [], unverified };
      } else {
        result = await publishHosted(binding, draft, intent, recheck, beforeDispatch);
      }
    } catch (error) {
      const undispatched = effects.pending(id)?.state === 'reserved';
      const refused = error instanceof ApiFailure && error.effectState === 'failed';
      const provenAbsent = binding.provider === 'local_git' && error instanceof ApiFailure && error.code === 'ISSUE_NOT_CREATED';
      if (provenAbsent || (!recheck && (undispatched || refused))) {
        effects.refuse(intent, error instanceof ApiFailure ? error.code : 'PROVIDER_ERROR');
      } else {
        effects.uncertain(intent);
      }
      return receipt;
    }
    effects.confirm(intent, result);
    if (binding.provider === 'local_git') {
      try { deps.sync(owner, binding.connectionId); }
      catch { recordSafeFailure('BRAINSTORM_SYNC_FAILED'); }
    }
    return receipt;
  }
  return {
    approve(binding: BoardBinding, id: string, input: BrainstormCommandDto) {
      if (input.action !== 'approve') throw new ApiFailure('INVALID_REQUEST');
      return publish(binding, id, input);
    },
    recheck(binding: BoardBinding, id: string, input: BrainstormCommandDto) {
      if (input.action !== 'recheck') throw new ApiFailure('INVALID_REQUEST');
      return publish(binding, id, input);
    },
  };
}
