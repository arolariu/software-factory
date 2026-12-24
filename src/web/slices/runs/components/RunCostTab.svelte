<script lang="ts">
  import type { RunDetailDto } from '../../../../shared/slices/runs/schemas.js';
  import { formatCreditsCompact } from '../control-room-client.js';
  import { costTableRows } from '../model.js';
  import { creditText, formatAiCreditsUsdEstimate } from '../../../shell/ui/units.js';
  import { tooltip } from '../../../shell/ui/tooltip.svelte.js';

  const { detail }: { detail: RunDetailDto } = $props();
  const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
  let usd = $state(false);
  const rows = $derived(costTableRows(detail.sessions, detail.costs));
  const counts = $derived.by(() => {
    const measured = new Set<string>();
    const missing = new Set<string>();
    for (const row of rows) (row.aiCredits === null ? missing : measured).add(row.session.id);
    const partial = [...missing].filter((id) => measured.has(id)).length;
    return { measured: measured.size - partial, partial, missing: missing.size - partial };
  });
  const total = $derived(rows.reduce((sum, row) => sum + (row.aiCredits ?? 0), 0));
</script>

<section class="sheet" aria-label="Run cost breakdown">
  <div class="card-head">
    <h2>Measured usage by session</h2>
    <span class="muted" data-numeric>{counts.measured} measured · {counts.partial} partly measured · {counts.missing} unmeasured {counts.missing === 1 ? 'session' : 'sessions'}</span>
    <button type="button" aria-pressed={usd} onclick={() => { usd = !usd; }}>Estimated USD</button>
    <span class="muted" data-numeric>{`Total: ${formatCreditsCompact(detail.run.usage)} credits`}</span>
  </div>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="table-wrap compact-list" tabindex="0" role="region" aria-label="Cost breakdown table">
    <table class="data-table" data-numeric>
      <thead>
        <tr>
          <th scope="col">Role</th>
          <th scope="col">Piece</th>
          <th scope="col">Model</th>
          <th scope="col">{usd ? 'Estimated USD' : 'AI credits'}</th>
          <th scope="col">Premium requests</th>
          <th scope="col">Source</th>
        </tr>
      </thead>
      <tbody>
        {#each rows as row}
          {@const piece = detail.pieces.find((item) => item.id === row.session.pieceId)}
          <tr>
            <td class="cap">{row.session.role}</td>
            <td {@attach tooltip(row.session.pieceId)}>{piece ? `Piece #${piece.ordinal} · ${piece.title}` : row.session.pieceId ?? '—'}</td>
            <td>{row.session.model}</td>
            <td>
              {#if row.aiCredits !== null}
                {usd ? formatAiCreditsUsdEstimate(row.aiCredits) : creditText(row.aiCredits, 0)}
                {#if total > 0}<span class="bar" style:width={`${row.aiCredits / total * 100}%`}></span>{/if}
              {:else}Unmeasured{/if}
            </td>
            <td>{row.premiumRequests !== null ? fmt.format(row.premiumRequests) : '—'}</td>
            <td class="muted">
              {row.source ? (row.source === 'tasks_api' ? "GitHub's report" : 'Copilot SDK') : 'Not reported'}
            </td>
          </tr>
        {/each}
        <tr><td>Merge</td><td>—</td><td>—</td><td>—</td><td>—</td><td class="muted">Not reported</td></tr>
      </tbody>
    </table>
  </div>
</section>

<style>
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .bar { display: block; block-size: 4px; background: var(--blue-mark); margin-top: var(--space-1); }
  .cap { text-transform: capitalize; }
  .card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-block-end: 1px solid var(--line);
  }
  .table-wrap { overflow-x: auto; }
  .data-table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .data-table th, .data-table td { padding: 7px var(--space-2); border-block-start: 1px solid var(--line); vertical-align: middle; }
  .data-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; white-space: nowrap; }
</style>
