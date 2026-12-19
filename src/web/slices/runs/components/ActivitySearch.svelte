<script lang="ts">
  import type { RunActivityEventDto } from '../../../../shared/slices/runs/schemas.js';
  import { triggerDownload } from '../../../shell/ui/download.js';

  let { search = $bindable(''), events, loaded, onSearch }: {
    search?: string; events: readonly RunActivityEventDto[]; loaded: number; onSearch: () => void;
  } = $props();

  function exportActivity() {
    const lines = events.map((event) => JSON.stringify(event)).join('\n');
    const stamp = new Date().toISOString().slice(0, 19).replace(/[-:]/g, '');
    triggerDownload(`run-activity-${stamp}Z.jsonl`, 'application/x-ndjson;charset=utf-8', `${lines}\n`);
  }
</script>

<div>
  <input type="search" aria-label="Search loaded activity" placeholder="Search titles and payload keys"
    bind:value={search} oninput={onSearch} />
  <span class="muted" data-numeric>{events.length} of {loaded} loaded</span>
  <button type="button" disabled={!events.length} onclick={exportActivity}>Export {events.length} matching {events.length === 1 ? 'event' : 'events'}</button>
</div>

<style>
  div { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-4); border-bottom: 1px solid var(--line); }
  input { flex: 1 1 22ch; min-inline-size: 0; }
</style>
