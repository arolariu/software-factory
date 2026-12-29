<script module lang="ts">
  import type { GitHubCacheStatusDto } from '../../../shared/slices/repositories/schemas.js';

  export const refreshProblems = {
    NETWORK: 'Network connection failed. Check your connection.',
    RATE_LIMITED: 'GitHub rate limit reached. Try again later.',
    PROVIDER_UNAVAILABLE: 'GitHub is unavailable. Try again later.',
    CACHE_FULL: 'Check disk space and the 2 GiB repository limit.',
    SOURCE_CHANGED: 'Check the default branch on GitHub.',
    FETCH_FAILED: 'Check Git, network and repository access.',
  } satisfies Record<NonNullable<GitHubCacheStatusDto['problem']>, string>;
</script>

<script lang="ts">
  import type { VerifiedSourceDto } from '../../../shared/slices/repo-connectors/schemas.js';
  import { DAY_MS } from '../../shell/constants.js';
  import { plural } from '../../shell/queue/scope-sync.js';
  import { clock } from '../../shell/ui/clock.svelte.js';
  import { tooltip } from '../../shell/ui/tooltip.svelte.js';
  import When from '../../shell/ui/When.svelte';

  const { source, label = 'Verified' }: { source: VerifiedSourceDto; label?: string } = $props();
  const days = $derived(Math.floor((clock.now - source.verifiedAt) / DAY_MS));
</script>

<span class="observation" data-numeric>
  <code>{source.branch}</code>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Expose the full commit on focus.) -->
  <code tabindex="0" {@attach tooltip(source.sha)}>{source.sha.slice(0, 8)}</code>
  <span class="muted">{label} <When at={new Date(source.verifiedAt).toISOString()} ago />
    {#if days >= 1}({plural(days, 'day', 'days')} ago){/if}
  </span>
</span>

<style>
  .observation { display: inline-flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-2); min-inline-size: 0; }
  code { font: var(--text-label)/1.4 var(--mono); overflow-wrap: anywhere; }
</style>
