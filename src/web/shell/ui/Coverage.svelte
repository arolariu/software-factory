<script lang="ts">
  import { useShell } from '../context.js';

  /** Repository entry awaiting an interactive or periodic access check. */
  export interface UncheckedRepository { id: string; connectionId: string; name: string }

  const { unchecked, checked, onChecked }: {
    unchecked: readonly UncheckedRepository[]; checked: number; onChecked: () => void | Promise<void>;
  } = $props();
  const shell = useShell();
  let checking = $state<ReadonlySet<string>>(new Set());
  let tried = $state<ReadonlySet<string>>(new Set());

  const scoped = $derived(shell.scope === null ? null : unchecked.find((repo) => repo.id === shell.scope) ?? null);
  const total = $derived(checked + unchecked.length);

  async function check(connectionId: string) {
    if (checking.has(connectionId)) return;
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

{#if scoped}
  {@const busy = checking.has(scoped.connectionId)}
  <div class="state-panel">
    <p class="state-heading">{`Access to ${scoped.name} needs a check`}</p>
    <p class="muted">Software Factory checks access about every 10 minutes while the portal is open. Check it now to see this repository here.</p>
    {#if tried.has(scoped.connectionId)}
      <p class="muted">{`${scoped.name}: access couldn't be confirmed. Try again, or reconnect it in `}<a href="/settings">Settings</a>.</p>
    {/if}
    <button type="button" disabled={busy} onclick={() => void check(scoped.connectionId)}>{busy ? 'Checking…' : 'Check access'}</button>
  </div>
{:else if shell.scope === null && unchecked.length > 0}
  <div class="notice coverage">
    <p class="summary">{`Showing ${checked} of ${total} repositories.`}</p>
    <ul>
      {#each unchecked as repo (repo.connectionId)}
        {@const busy = checking.has(repo.connectionId)}
        <li>
          <span>
            {#if tried.has(repo.connectionId)}
              {`${repo.name}: access couldn't be confirmed. Try again, or reconnect it in `}<a href="/settings">Settings</a>.
            {:else}
              {`${repo.name}: access needs a check`}
            {/if}
          </span>
          <button type="button" disabled={busy} aria-label={`Check access to ${repo.name}`}
            onclick={() => void check(repo.connectionId)}>{busy ? 'Checking…' : 'Check access'}</button>
        </li>
      {/each}
    </ul>
  </div>
{/if}

<style>
  .coverage { display: grid; gap: var(--space-2); }
  .summary { margin: 0; font-weight: 600; color: var(--ink); }
  ul { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4); }
  li button { min-block-size: var(--target); padding-block: 0; font-size: var(--text-label); }
</style>
