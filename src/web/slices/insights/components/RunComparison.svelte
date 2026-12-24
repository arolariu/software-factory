<script lang="ts">
  import type { InsightsRunDto } from '../../../../shared/slices/insights/schemas.js';
  import { keyboardScroll } from '../../../shell/ui/keys.js';
  import { STAGE_DISPLAY_NAMES } from '../constants.js';
  import { formatCredits, formatValue } from '../model.js';

  const { left, right, onClear }: { left: InsightsRunDto; right: InsightsRunDto; onClear: () => void } = $props();
  type Reading = Pick<InsightsRunDto, 'credits' | 'unmeasuredSessions' | 'sessions'>;
  const scopes = $derived([
    { name: 'Selected', a: left.selection, b: right.selection },
    { name: 'Range', a: left, b: right },
    { name: 'Whole run', a: left.wholeRun, b: right.wholeRun },
  ]);

  function difference(a: Reading, b: Reading) {
    if (a?.credits == null || b?.credits == null || a.unmeasuredSessions || b.unmeasuredSessions ||
        a.sessions === undefined || a.sessions !== b.sessions) return 'Not comparable';
    const delta = b.credits - a.credits;
    return `${delta > 0 ? '+' : ''}${formatValue(delta)}`;
  }
</script>

{#snippet value(item: Reading)}
  {#if item}
    <strong>{formatCredits(item.credits, item.unmeasuredSessions)}</strong>
    <div class="muted">{item.sessions === undefined ? 'Session count unavailable' : `${item.sessions} sessions`} · {item.unmeasuredSessions} unmeasured</div>
  {:else}
    Unavailable
  {/if}
{/snippet}

<section aria-label="Run comparison">
  <div class="controls">
    <strong>Compare loaded runs</strong>
    <button type="button" onclick={onClear}>Clear comparison</button>
  </div>
  <p class="muted">Uncheck a run to choose another. Differences require complete readings with matching session counts.</p>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex (Keyboard-scrollable comparison.) -->
  <div class="scroll" tabindex="0" role="region" aria-label="Credit differences" use:keyboardScroll>
    <table data-numeric>
      <thead>
        <tr>
          <th scope="col">AI credits</th>
          {#each [left, right] as run}
            <th scope="col" data-compared-run>{run.repoName} #{run.workItemKey}<br />{run.title}</th>
          {/each}
          <th scope="col">Second minus first</th>
        </tr>
      </thead>
      <tbody>
        {#each scopes as scope}
          <tr><th scope="row">{scope.name}</th><td>{@render value(scope.a)}</td><td>{@render value(scope.b)}</td>
            <td>{difference(scope.a, scope.b)}</td></tr>
        {/each}
        <tr>
          <th scope="row">Selected model and stage</th>
          {#each [left, right] as run}
            <td>
              {#each run.selection?.byModelStage ?? [] as entry}
                <div>{entry.model} · {STAGE_DISPLAY_NAMES[entry.stage] ?? entry.stage}</div>
                {@render value(entry)}
              {:else}Unavailable{/each}
            </td>
          {/each}
          <td class="muted">Included in Selected</td>
        </tr>
      </tbody>
    </table>
  </div>
</section>

<style>
  section { min-inline-size: 0; }
  .controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .scroll { overflow-x: auto; }
  table { inline-size: 100%; min-inline-size: 38rem; table-layout: fixed; border-collapse: collapse; }
  th, td { padding: var(--space-2); border-block-end: 1px solid var(--line); text-align: start; vertical-align: top; overflow-wrap: anywhere; }
  p, .muted { font-size: var(--text-label); margin-block: var(--space-1); }
</style>
