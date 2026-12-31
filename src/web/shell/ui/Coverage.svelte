<script lang="ts">
  import { useShell } from '../context.js';
  import { repositoryHref } from '../routing/routes.js';

  /** Repository entry awaiting an interactive or periodic access check. */
  export interface UncheckedRepository { id: string; connectionId: string; name: string }

  const { unchecked, checked, onChecked }: {
    unchecked: readonly UncheckedRepository[]; checked: number; onChecked: () => void | Promise<void>;
  } = $props();
  const shell = useShell();
  let checking = $state<ReadonlySet<string>>(new Set());
  let tried = $state<ReadonlySet<string>>(new Set());
  let submitting = $state(false);

  const repositories = $derived([...new Map(unchecked.map((repo) => [repo.connectionId, repo])).values()]);
  const progress = $derived(new Map(shell.accessProgress?.map(({ id, state }) => [id, state])));
  const running = $derived(submitting || shell.accessProgress?.some(({ state }) => state === 'waiting' || state === 'checking'));
  const remaining = $derived(repositories.filter((repo) => progress.get(repo.connectionId) !== 'checked'));
  const available = $derived(remaining.map((repo) => repo.connectionId).filter((id) => !busy(id)));
  const scoped = $derived(shell.scope === null ? null : remaining.find((repo) => repo.id === shell.scope) ?? null);
  const total = $derived(checked + repositories.length);

  function busy(id: string) {
    return checking.has(id) || progress.get(id) === 'checking' || progress.get(id) === 'waiting';
  }

  async function checkRemaining() {
    if (!shell.checkRemaining || running || !available.length) return;
    submitting = true;
    try { await shell.checkRemaining(available); }
    finally { submitting = false; }
  }

  async function check(connectionId: string) {
    if (busy(connectionId)) return;
    checking = new Set([...checking, connectionId]);
    try {
      await shell.checkAccess(connectionId);
      await onChecked();
      tried = new Set([...tried, connectionId]);
    } finally {
      const next = new Set(checking);
      next.delete(connectionId);
      checking = next;
    }
  }
</script>

{#snippet checkButton(repo: UncheckedRepository, includeName: boolean)}
  {@const checkingNow = busy(repo.connectionId)}
  <button type="button" disabled={checkingNow} aria-label={includeName ? `Check access to ${repo.name}` : undefined}
    onclick={() => void check(repo.connectionId)}>
    {progress.get(repo.connectionId) === 'waiting' ? 'Waiting…' : checkingNow ? 'Checking…' : 'Check access'}
  </button>
{/snippet}

{#if scoped}
  <div class="state-panel">
    <p class="state-heading">{`Access to ${scoped.name} needs a check`}</p>
    <p class="muted">Software Factory checks access about every 10 minutes while the portal is open. Check it now to see this repository here.</p>
    {#if !busy(scoped.connectionId) && (tried.has(scoped.connectionId) || progress.get(scoped.connectionId) === 'unconfirmed')}
      <p class="muted" role="status">{`${scoped.name}: access couldn't be confirmed. Try again, or reconnect it in `}<a href={repositoryHref(scoped.connectionId)}>Repositories</a>.</p>
    {/if}
    {@render checkButton(scoped, false)}
  </div>
{:else if shell.scope === null && remaining.length > 0}
  <div class="notice coverage">
    <div class="actions">
      <p class="summary" data-numeric>{`Showing ${checked} of ${total} repositories.`}</p>
      {#if shell.checkRemaining}
        <button type="button" disabled={running || !available.length} onclick={checkRemaining}>
          Check remaining repositories
        </button>
      {/if}
    </div>
    <ul>
      {#each remaining as repo (repo.connectionId)}
        {@const state = progress.get(repo.connectionId)}
        <li>
          <span role={state === 'unconfirmed' || tried.has(repo.connectionId) ? 'status' : undefined}>
            {#if state === 'waiting'}
              {`${repo.name}: waiting`}
            {:else if busy(repo.connectionId)}
              {`${repo.name}: checking access`}
            {:else if state === 'unconfirmed' || tried.has(repo.connectionId)}
              {`${repo.name}: access couldn't be confirmed. Try again, or reconnect it in `}<a href={repositoryHref(repo.connectionId)}>Repositories</a>.
            {:else}
              {`${repo.name}: access needs a check`}
            {/if}
          </span>
          {@render checkButton(repo, true)}
        </li>
      {/each}
    </ul>
  </div>
{/if}

<style>
  .state-panel, .coverage { overflow-wrap: anywhere; }
  .coverage { display: grid; gap: var(--space-2); }
  .summary { margin: 0; font-weight: 600; color: var(--ink); }
  ul { display: grid; max-block-size: 35dvh; overflow: auto; margin: 0; padding: 0; list-style: none; }
  .actions, li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4); }
  li { padding-block: var(--space-1); }
  li + li { border-block-start: 1px solid var(--line); }
  li button { min-block-size: var(--target); padding-block: 0; font-size: var(--text-label); }
</style>
