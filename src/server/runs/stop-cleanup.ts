import { ApiFailure } from '../http/problems.js';
import type { RunEffects } from '../persistence/run-effects.js';
import type { RunStore } from '../persistence/run-store.js';
import { reconcileDelayMs } from './effects-runner.js';
import { RunAccessLost, type EffectKind, type GitHubPort, type RunAccess, type RunRecord } from './types.js';

type CleanupKind = Extract<EffectKind, 'close_pull' | 'draft_pull' | 'delete_branch'>;
type Dependencies = {
  run: RunRecord; store: RunStore; effects: RunEffects; access: RunAccess; now: () => number; signal: AbortSignal | undefined;
};

const refused = new Set(['ACCESS_DENIED', 'AUTH_REQUIRED', 'NOT_FOUND', 'INVALID_REQUEST', 'CAPABILITY_UNAVAILABLE']);

export async function cleanupStoppedRun({ run, store, effects, access, now, signal }: Dependencies): Promise<void> {
  if (store.run(run.id)?.state !== 'stopped' || run.stopCleanupState !== 'pending' || run.stopDisposition === null) return;
  const finish = (state: 'succeeded' | 'failed', message: string) => {
    store.atomic(() => {
      if (state === 'failed') {
        for (const effect of effects.unsettled(run.id)) {
          if ((effect.kind === 'close_pull' || effect.kind === 'draft_pull' || effect.kind === 'delete_branch') &&
            (effect.state === 'in_flight' || effect.state === 'uncertain')) effects.abandon(effect.id, 'PROVIDER_ERROR');
        }
      }
      store.recordCleanup(run.id, state, message);
      store.addActivity(run.id, 'note', message);
    });
  };
  const wait = (part: string, at: number) => {
    const message = `Couldn't confirm ${part}; checking GitHub again.`;
    store.atomic(() => {
      store.recordCleanup(run.id, 'pending', message);
      store.schedule(run.id, at);
      if (store.activity(run.id, 1)[0]?.label !== message) store.addActivity(run.id, 'note', message);
    });
  };
  const recheckFailure = (part: string, error: unknown) => {
    if (signal?.aborted) return;
    if (error instanceof RunAccessLost || (error instanceof ApiFailure && refused.has(error.code))) {
      finish('failed', `Couldn't confirm ${part}: GitHub access is unavailable.`);
    } else {
      wait(part, now() + (error instanceof ApiFailure && error.code === 'RATE_LIMITED'
        ? (error.retryAfter ?? 60) * 1_000 : reconcileDelayMs));
    }
  };
  let part = run.stopDisposition === 'draft' ? 'mark pull request as draft' : 'close pull request';
  try {
    if (store.sessions(run.id).some(({ active }) => active)) {
      return finish('failed', `Couldn't ${part}: session termination could not be verified.`);
    }
    if (run.pull === null) return finish('failed', `Couldn't ${part}: pull request is unavailable.`);
    let github: GitHubPort;
    try {
      github = access.openRepository ? await access.openRepository(run, signal) : (await access.open(run, signal)).github;
    } catch (error) {
      if (!(error instanceof RunAccessLost) || error.code !== 'GENERATION_ADVANCED' || error.generation === null) throw error;
      const current = { ...run, connectionGeneration: error.generation };
      github = access.openRepository ? await access.openRepository(current, signal) : (await access.open(current, signal)).github;
      store.advanceGeneration(run.id, error.generation);
    }
    const number = run.pull.number;
    const pull = () => github.pull(number);
    const initial = await pull();
    const previousWrite = effects.stopConflicts(run.id)[0];
    if (previousWrite) {
      const previousPart = previousWrite.kind === 'merge_pull' ? 'merge pull request' : 'mark pull request ready';
      if (now() < previousWrite.updatedAt + reconcileDelayMs) {
        wait(previousPart, previousWrite.updatedAt + reconcileDelayMs);
        return;
      }
      if (previousWrite.kind === 'merge_pull' && initial?.merged) {
        effects.confirm(previousWrite.id, 'satisfied');
      } else {
        return finish('failed', `Couldn't confirm ${previousPart}; cleanup was not performed.`);
      }
      if (effects.stopConflicts(run.id).length > 0) {
        wait(previousPart, now() + reconcileDelayMs);
        return;
      }
    }
    if (initial === null || initial.merged || (run.stopDisposition === 'draft' && initial.state === 'closed')) {
      for (const [kind, description] of [
        ['close_pull', 'close pull request'], ['draft_pull', 'mark pull request as draft'],
      ] as const) {
        const effect = effects.find(run.id, kind, `stop:${kind}`);
        if (!effect || (effect.state !== 'in_flight' && effect.state !== 'uncertain')) continue;
        part = description;
        if (now() < effect.updatedAt + reconcileDelayMs) return wait(part, effect.updatedAt + reconcileDelayMs);
        if (kind === 'close_pull' || initial === null || initial.merged || initial.draft) {
          effects.confirm(effect.id, 'satisfied');
        } else {
          effects.abandon(effect.id, 'PROVIDER_ERROR');
          return finish('failed', `Couldn't confirm ${part}: pull request is closed.`);
        }
      }
    }
    const finishMerged = async () => {
      const deletion = effects.find(run.id, 'delete_branch', 'stop:delete_branch');
      if (deletion && (deletion.state === 'in_flight' || deletion.state === 'uncertain')) {
        part = 'delete branch';
        if (now() < deletion.updatedAt + reconcileDelayMs) return wait(part, deletion.updatedAt + reconcileDelayMs);
        if (run.stopPullBranch !== null && !(await github.branchExists(run.stopPullBranch))) {
          effects.confirm(deletion.id, 'satisfied');
        } else {
          effects.abandon(deletion.id, 'PROVIDER_ERROR');
          return finish('failed', "Couldn't confirm delete branch; pull request is merged.");
        }
      }
      return finish('succeeded', 'Pull request was merged; no further cleanup was performed.');
    };
    if (initial?.merged) return await finishMerged();

    let branch = run.stopPullBranch;
    if (run.stopDisposition === 'abandon' && branch === null && initial !== null &&
      initial.headRepoId === run.providerRepoId && initial.headRef) {
      const repository = await github.repository();
      if (repository.id === run.providerRepoId && initial.headRef !== run.defaultBranch &&
        initial.headRef !== repository.defaultBranch) {
        store.recordStopBranch(run.id, initial.headRef);
        branch = store.run(run.id)?.stopPullBranch ?? null;
      }
    }

    const perform = async (kind: CleanupKind, description: string, satisfied: () => Promise<boolean>,
      act: () => Promise<void>): Promise<boolean> => {
      part = description;
      const subject = `stop:${kind}`;
      const existing = effects.find(run.id, kind, subject);
      if (existing?.state === 'confirmed') {
        if (await satisfied()) return true;
        finish('failed', `Couldn't confirm ${part}: GitHub state changed.`);
        return false;
      }
      if (existing?.state === 'failed') {
        finish('failed', `Couldn't ${part}.`);
        return false;
      }
      if (existing?.state === 'uncertain' || existing?.state === 'in_flight') {
        if (now() < existing.updatedAt + reconcileDelayMs) {
          wait(part, existing.updatedAt + reconcileDelayMs);
          return false;
        }
        try {
          if (await satisfied()) {
            effects.confirm(existing.id, 'satisfied');
            store.addActivity(run.id, 'effect', `Confirmed ${part}`);
            return true;
          }
          effects.abandon(existing.id, 'PROVIDER_ERROR');
          finish('failed', `Couldn't confirm ${part}.`);
        } catch (error) {
          recheckFailure(part, error);
        }
        return false;
      }
      if (await satisfied()) return true;
      const effect = effects.reserve({ runId: run.id, pieceId: null, kind, subject, generation: run.connectionGeneration });
      if (store.run(run.id)?.state !== 'stopped' || store.run(run.id)?.stopCleanupState !== 'pending') return false;
      if (!effects.begin(effect.id)) {
        wait(part, now() + reconcileDelayMs);
        return false;
      }
      try {
        await act();
      } catch (error) {
        if (error instanceof ApiFailure && error.code === 'RATE_LIMITED') {
          effects.defer(effect.id);
          wait(part, now() + (error.retryAfter ?? 60) * 1_000);
          return false;
        }
        if (error instanceof ApiFailure && (error.code === 'NOT_FOUND' || error.code === 'INVALID_REQUEST')) {
          try {
            if (await satisfied()) {
              effects.confirm(effect.id, 'satisfied');
              store.addActivity(run.id, 'effect', `Confirmed ${part}`);
              return true;
            }
          } catch {
            // The provider refusal remains the outcome when a follow-up read is unavailable.
          }
        }
        if (error instanceof ApiFailure && refused.has(error.code)) {
          effects.fail(effect.id, error.code);
          finish('failed', `Couldn't ${part} (${error.code}).`);
        } else {
          effects.uncertain(effect.id, 'PROVIDER_ERROR');
          if (!signal?.aborted) wait(part, now() + reconcileDelayMs);
        }
        return false;
      }
      let verificationError: unknown;
      try {
        if (await satisfied()) {
          effects.confirm(effect.id, 'satisfied');
          store.addActivity(run.id, 'effect', `Completed ${part}`);
          return true;
        }
      } catch (error) {
        verificationError = error;
      }
      effects.uncertain(effect.id, 'PROVIDER_ERROR');
      if (verificationError !== undefined) recheckFailure(part, verificationError);
      else if (!signal?.aborted) wait(part, now() + reconcileDelayMs);
      return false;
    };

    if (run.stopDisposition === 'draft') {
      if (initial === null) return finish('succeeded', 'Pull request is already absent.');
      if (initial.state === 'closed') return finish('failed', "Couldn't mark pull request as draft: it is closed.");
      if (!(await perform('draft_pull', part, async () => {
        const current = await pull();
        return current === null || current.merged || current.draft;
      }, () => github.draftPull(number)))) return;
      return finish('succeeded', 'Pull request is draft; branch was preserved.');
    }

    if (!(await perform('close_pull', part, async () => {
      const current = await pull();
      return current === null || current.merged || current.state === 'closed';
    }, () => github.closePull(number)))) return;
    if (run.stopDisposition === 'close') return finish('succeeded', 'Pull request is closed; branch was preserved.');
    part = 'delete branch';
    const current = await pull();
    if (current?.merged) return await finishMerged();
    const repository = await github.repository();
    if (branch === null || branch === run.defaultBranch || branch === repository.defaultBranch ||
      repository.id !== run.providerRepoId ||
      (current !== null && (current.state !== 'closed' || current.headRepoId !== run.providerRepoId || current.headRef !== branch))) {
      return finish('failed', "Couldn't delete branch: its recorded identity could not be verified.");
    }
    if (!(await perform('delete_branch', part, async () => !(await github.branchExists(branch)), async () => {
      const latest = await pull();
      if (latest?.merged || (latest !== null &&
        (latest.state !== 'closed' || latest.headRepoId !== run.providerRepoId || latest.headRef !== branch))) {
        throw new ApiFailure('INVALID_REQUEST');
      }
      await github.deleteBranch(branch);
    }))) return;
    finish('succeeded', 'Pull request is closed and branch is absent.');
  } catch (error) {
    if (signal?.aborted) return;
    const unresolved = effects.unsettled(run.id).find(({ kind, state }) =>
      (kind === 'close_pull' || kind === 'draft_pull' || kind === 'delete_branch') && state !== 'failed');
    if (unresolved) {
      part = unresolved.kind === 'delete_branch' ? 'delete branch'
        : unresolved.kind === 'draft_pull' ? 'mark pull request as draft' : 'close pull request';
      recheckFailure(part, error);
    } else if (!(error instanceof RunAccessLost) && (!(error instanceof ApiFailure) ||
      error.code === 'RATE_LIMITED' || error.code === 'PROVIDER_ERROR')) {
      wait(part, now() + (error instanceof ApiFailure && error.code === 'RATE_LIMITED'
        ? (error.retryAfter ?? 60) * 1_000 : reconcileDelayMs));
    } else finish('failed', `Couldn't ${part}: GitHub status is unavailable.`);
  }
}
