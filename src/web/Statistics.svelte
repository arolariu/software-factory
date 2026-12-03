<script lang="ts">
  import ReportFrame from './ReportFrame.svelte';
  import { readReport } from './report-read.svelte.js';
  const report = readReport<'statistics'>('/api/statistics', 'Statistics are unavailable. Try again later.');
  const stats = $derived(report.data);
  const weeks = $derived((stats?.weekly ?? []).toSorted((left, right) => left.weekStart.localeCompare(right.weekStart)));
  const largest = $derived(Math.max(1, ...(stats?.repositories ?? []).map((repo) => repo.completed)));
  const range = $derived(weeks.map((week) => week.weekStart).slice(0, 1).concat(weeks.slice(-1).map((week) => week.weekStart)).join(' through '));
</script>

<ReportFrame title="Statistics" {report}>
  {#if stats}
    <dl data-numeric>
      <div><dt>Active tasks</dt><dd>{stats.activeTasks}</dd></div>
      <div><dt>Completed</dt><dd>{stats.completed}</dd></div>
      <div><dt>Stopped</dt><dd>{stats.stopped}</dd></div>
      <div><dt>Failed</dt><dd>{stats.failed}</dd></div>
      <div><dt>Draft PRs</dt><dd>{stats.draftPrs}</dd></div>
    </dl>
    <div class="stats-meta">
      <p class="muted" data-numeric>{`Measured credits: ${stats.credits.measured ?? 'Not measured'}. ${stats.credits.unmeasuredTasks} tasks have no recorded credits.`}</p>
      {#if weeks.length}
        <p class="muted" data-numeric>{`Week starts: ${range}`}</p>
      {/if}
    </div>
    <div class="statistics-grid">
      <div class="table-wrap">
        <table>
          <caption>Weekly outcomes</caption>
          <thead><tr><th scope="col">Week</th><th scope="col">Completed</th><th scope="col">Credits</th></tr></thead>
          <tbody>
            {#each weeks as week (week.weekStart)}
              <tr><th scope="row">{week.weekStart}</th><td>{week.completed ?? 'Not measured'}</td><td>{week.credits ?? 'Not measured'}</td></tr>
            {/each}
          </tbody>
        </table>
      </div>
      {#if stats.repositories.length}
        <div class="table-wrap">
          <table>
            <caption>Repository outcomes</caption>
            <thead><tr><th scope="col">Repository</th><th scope="col">Completed</th><th scope="col">Stopped</th><th scope="col">Failed</th><th scope="col">Draft PRs</th></tr></thead>
            <tbody>
              {#each stats.repositories as repo (repo.repoId)}
                <tr>
                  <th scope="row">{repo.repoId}</th>
                  <td>
                    <span class="completed-cell">
                      <span>{repo.completed}</span>
                      <meter aria-label={`Completed tasks for ${repo.repoId}`} min="0" max={largest} value={repo.completed}></meter>
                    </span>
                  </td>
                  <td>{repo.stopped}</td><td>{repo.failed}</td><td>{repo.draftPrs}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
    </div>
  {/if}
</ReportFrame>

<style>
  dl { display: grid; grid-template-columns: repeat(auto-fit, minmax(7.5rem, 1fr)); margin: 0; border-bottom: 1px solid var(--line); background: var(--quiet); }
  dl > div { padding: 10px 14px; border-inline-end: 1px solid var(--line); }
  dl > div:last-child { border-inline-end: 0; }
  dt { color: var(--muted); font-size: 12px; font-weight: 600; }
  dd { margin: 2px 0 0; font-size: 20px; font-weight: 700; line-height: 1.2; color: var(--ink); }
  .stats-meta { display: flex; flex-wrap: wrap; align-items: baseline; justify-content: space-between; gap: 4px 16px; padding: 8px 14px; border-bottom: 1px solid var(--line); font-size: 12px; }
  .stats-meta p { margin: 0; }
  .statistics-grid { display: grid; grid-template-columns: minmax(0, 1fr) minmax(0, 1.45fr); align-items: start; gap: 12px; padding: 12px 14px 14px; }
  .table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); min-width: 0; background: var(--surface); }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; text-align: left; }
  caption { padding: 8px 12px; text-align: left; font-size: 13px; font-weight: 700; color: var(--ink); border-bottom: 1px solid var(--line); }
  thead th { padding: 6px 10px; color: var(--muted); background: var(--quiet); font-size: 12px; font-weight: 600; white-space: nowrap; }
  thead th:not(:first-child), tbody td { text-align: right; }
  tbody th, tbody td { padding: 7px 10px; border-top: 1px solid var(--line); vertical-align: middle; }
  tbody th { font-weight: 600; color: var(--ink); overflow-wrap: break-word; }
  tbody td { white-space: nowrap; }
  tbody tr:hover { background: color-mix(in srgb, var(--quiet) 60%, transparent); }
  .completed-cell { display: inline-flex; flex-direction: column; align-items: flex-end; gap: 3px; }
  meter { display: block; width: 3.75rem; height: 5px; }
  meter::-webkit-meter-bar { background: var(--quiet); border: 0; border-radius: 2px; }
  meter::-webkit-meter-optimum-value { background: var(--action); border-radius: 2px; }
  meter::-moz-meter-bar { background: var(--action); border-radius: 2px; }
  @media (max-width: 860px) {
    .statistics-grid { grid-template-columns: minmax(0, 1fr); }
    dl > div { border-inline-end: 0; border-bottom: 1px solid var(--line); }
    dl > div:last-child { border-bottom: 0; }
  }
</style>
