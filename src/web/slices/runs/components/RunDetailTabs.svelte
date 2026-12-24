<script lang="ts">
  import type { RunDetailDto } from '../../../../shared/slices/runs/schemas.js';
  import { tabKeys } from '../../../shell/ui/keys.js';
  import { runTabs } from '../model.js';
  import type { LivePull, TabId } from '../types.js';

  const { uid, detail, livePull, activeTab, onSelectTab }: {
    uid: string;
    detail: RunDetailDto;
    livePull: LivePull | null;
    activeTab: TabId;
    onSelectTab: (tab: TabId) => void;
  } = $props();

  function tabCount(tab: TabId) {
    if (tab === 'pieces') return detail.pieces.length;
    if (tab === 'plan' && detail.plan) return `v${detail.plan.revision}`;
    if (tab === 'files' && livePull) return `${livePull.files.length}${livePull.filesComplete ? '' : '+'}`;
    if (tab === 'sessions') return detail.sessions.length;
    return null;
  }
</script>

<div class="proof-tabs" role="tablist" aria-label="Run views" use:tabKeys={(index) => onSelectTab(runTabs[index]!)}>
  {#each runTabs as tab (tab)}
    {@const count = tabCount(tab)}
    <button type="button" role="tab" id={`${uid}-${tab}`} aria-controls={`${uid}-panel`}
      tabindex={tab === activeTab ? 0 : -1} aria-selected={tab === activeTab} onclick={() => onSelectTab(tab)}>
      {tab[0]!.toUpperCase() + tab.slice(1)}
      {#if count !== null}<span class="tab-count" aria-hidden="true" data-numeric>{count}</span>{/if}
    </button>
  {/each}
</div>

<style>
  .tab-count { margin-inline-start: 4px; font-size: var(--text-label); }
</style>
