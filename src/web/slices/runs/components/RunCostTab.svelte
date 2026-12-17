<script lang="ts">
  import { formatCreditsCompact, type RunDetail } from '../control-room-client.js';
  import { costTableRows } from '../model.js';

  const { detail }: { detail: RunDetail } = $props();
  const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
</script>

<section class="sheet" aria-label="Run cost breakdown">
  <div class="card-head">
    <h2>Measured usage by session</h2>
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
          <th scope="col">AI credits</th>
          <th scope="col">Premium requests</th>
          <th scope="col">Source</th>
        </tr>
      </thead>
      <tbody>
        {#each costTableRows(detail.sessions, detail.costs) as row}
          <tr>
            <td class="cap">{row.session.role}</td>
            <td class="mono">{row.session.pieceId ?? '—'}</td>
            <td>{row.session.model}</td>
            <td>{row.aiCredits !== null ? fmt.format(row.aiCredits) : '—'}</td>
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
  .mono { font: var(--text-label)/1.4 var(--mono); }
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
