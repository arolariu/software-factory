<script lang="ts">
  import { useShell } from '../../shell/context.js';
  const { reposReady, copilotReady, started }: { reposReady: boolean; copilotReady: boolean; started: boolean } = $props();
  const { drafts } = useShell();
  const key = 'setup:collapsed';
  let collapsed = $state(drafts.queues.read(key, (value): value is boolean => typeof value === 'boolean') ?? false);
  const steps = $derived([
    { title: 'Connect a repository', done: reposReady,
      text: 'In Factory › Repositories, enter a GitHub.com URL or choose Classic Git for a trusted repository on the factory host. Classic Git supports Factory-managed only. Runs use a separate clone, but commands run on the host.',
      href: reposReady ? '/repositories' : '/repositories#connect', label: reposReady ? 'Connected' : 'Connect' },
    { title: 'Link your Copilot account', done: copilotReady,
      text: 'Authorize Copilot separately. Classic Git needs no GitHub repository grant, but model calls still go to Copilot.',
      href: '/settings/copilot', label: copilotReady ? 'Linked' : 'Link Copilot' },
    { title: 'Sync and start your first run', done: started,
      text: 'In Issues, sync your repository and start a run from an open issue. With Classic Git, review the local pull request in the portal. There are no hosted checks.',
      href: '/issues', label: 'Open Issues' },
  ]);
</script>

<section class="sheet" aria-label="Finish setting up your factory">
  <div class="head">
    <h2>Finish setting up your factory</h2>
    <button type="button" class="quiet-action" aria-expanded={!collapsed}
      onclick={() => { collapsed = !collapsed; drafts.queues.put(key, collapsed); }}>
      {collapsed ? `Expand setup steps (${steps.filter((step) => step.done).length}/3 complete)` : 'Collapse setup steps'}
    </button>
    <a href="/settings">Open Settings</a>
  </div>
  {#if !collapsed}
    <ol>
      {#each steps as step, i}
        <li>
          <span class:done={step.done}>{step.done ? '✓' : i + 1}</span>
          <div><strong>{step.title}</strong><p class="muted">{step.text}</p></div>
          <a class="control-link" href={step.href}>{step.label}</a>
        </li>
      {/each}
    </ol>
  {/if}
</section>

<style>
  .head, li { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-3); padding: var(--space-3) var(--space-4); }
  h2 { font-size: var(--text-section); margin: 0 auto 0 0; }
  ol { margin: 0; padding: 0; list-style: none; }
  li { border-top: 1px solid var(--line); }
  li div { flex: 1 1 28ch; }
  p { margin: 2px 0 0; font-size: var(--text-label); }
  span { display: grid; place-items: center; width: 22px; height: 22px; border-radius: 50%; border: 1px solid var(--stroke); }
  .done { border-color: var(--green-mark); background: var(--green-fill); color: var(--green-ink); }
</style>
