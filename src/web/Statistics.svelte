<script lang="ts">
  import ReportFrame from './ReportFrame.svelte';
  import { readReport } from './report-read.svelte.js';
  import Coverage from './shell/Coverage.svelte';
  import { useShell } from './shell/context.js';
  import { pageTitles } from './shell/routes.js';
  const uid = $props.id();
  const shell = useShell();
  const report = readReport<'statistics'>('/api/statistics', 'Statistics are unavailable. Try again later.');
  const stats = $derived(report.data);
  const unchecked = $derived(stats?.unchecked ?? []);
  const checkedCount = $derived(stats?.repositories.length ?? 0);
  const scopedRepo = $derived(shell.scope === null ? null : stats?.repositories.find((repo) => repo.repoId === shell.scope) ?? null);
  const scopedUnchecked = $derived(shell.scope !== null && unchecked.some((repo) => repo.id === shell.scope));
  const context = $derived(shell.scope !== null ? `${shell.scopeName ?? shell.scope} only`
    : unchecked.length > 0 ? `${checkedCount} of ${checkedCount + unchecked.length} repositories` : 'All repositories');
</script>

<ReportFrame title={pageTitles.statistics} {context} {report}>
  {#if stats}
    {#if shell.scope !== null}
      {#if scopedRepo}
        <dl data-numeric>
          <div><dt>Active tasks</dt><dd>{scopedRepo.activeTasks}</dd></div>
          <div><dt>Completed</dt><dd>{scopedRepo.completed}</dd></div>
          <div><dt>Stopped</dt><dd>{scopedRepo.stopped}</dd></div>
          <div><dt>Failed</dt><dd>{scopedRepo.failed}</dd></div>
          <div><dt>Draft PRs</dt><dd>{scopedRepo.draftPrs}</dd></div>
        </dl>
        <p class="muted">{`Measured credits: ${scopedRepo.credits.measured ?? 'Not measured'}. ${scopedRepo.credits.unmeasuredTasks} tasks have no recorded credits.`}</p>
        <p class="muted">Weekly outcomes and team runs aren't split by repository, so they show under All repositories.</p>
      {:else if scopedUnchecked}
        <Coverage {unchecked} checked={checkedCount} onChecked={report.refresh} />
      {:else}
        <div class="state-panel"><p class="state-heading">No statistics for this repository scope.</p></div>
      {/if}
    {:else}
      <Coverage {unchecked} checked={checkedCount} onChecked={report.refresh} />
      {@const weeks = stats.weekly.toSorted((left, right) => left.weekStart.localeCompare(right.weekStart))}
      {@const largest = Math.max(1, ...stats.repositories.map((repo) => repo.completed))}
      {@const range = weeks.map((week) => week.weekStart).slice(0, 1).concat(weeks.slice(-1).map((week) => week.weekStart)).join(' through ')}
      <dl data-numeric>
        <div><dt>Active tasks</dt><dd>{stats.activeTasks}</dd></div>
        <div><dt>Completed</dt><dd>{stats.completed}</dd></div>
        <div><dt>Stopped</dt><dd>{stats.stopped}</dd></div>
        <div><dt>Failed</dt><dd>{stats.failed}</dd></div>
        <div><dt>Draft PRs</dt><dd>{stats.draftPrs}</dd></div>
      </dl>
      <p class="muted">{`Measured credits: ${stats.credits.measured ?? 'Not measured'}. ${stats.credits.unmeasuredTasks} tasks have no recorded credits.`}</p>
      {#if weeks.length}
        <p class="muted">{`Week starts: ${range}`}</p>
      {/if}
      <div class="statistics-grid">
      <!-- Scrollable table wrapper needs keyboard focus so overflowing columns can be scrolled without a pointer. -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="table-wrap" tabindex="0" role="region" aria-labelledby={`${uid}-weekly`}>
      <table>
        <caption id={`${uid}-weekly`}>Weekly outcomes</caption>
        <thead><tr><th scope="col">Week</th><th scope="col">Completed</th><th scope="col">Credits</th></tr></thead>
        <tbody>
          {#each weeks as week (week.weekStart)}
            <tr><th scope="row">{week.weekStart}</th><td>{week.completed ?? 'Not measured'}</td><td>{week.credits ?? 'Not measured'}</td></tr>
          {/each}
        </tbody>
      </table>
      </div>
      {#if stats.repositories.length}
        <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
        <div class="table-wrap" tabindex="0" role="region" aria-labelledby={`${uid}-repositories`}>
          <table>
            <caption id={`${uid}-repositories`}>Repository outcomes</caption>
            <thead><tr><th scope="col">Repository</th><th scope="col">Completed</th><th scope="col">Stopped</th><th scope="col">Failed</th><th scope="col">Draft PRs</th></tr></thead>
            <tbody>
              {#each stats.repositories as repo (repo.repoId)}
                <tr>
                  <th scope="row">{repo.name}</th>
                  <td>{repo.completed} <meter aria-label={`Completed tasks for ${repo.name}`} min="0" max={largest} value={repo.completed}></meter></td>
                  <td>{repo.stopped}</td><td>{repo.failed}</td><td>{repo.draftPrs}</td>
                </tr>
              {/each}
            </tbody>
          </table>
        </div>
      {/if}
      </div>
      {#if stats.runs}
        {@const runs = stats.runs}
        {@const usage = runs.usage}
        <section class="team-runs" aria-labelledby="team-runs-heading" data-numeric>
          <h2 id="team-runs-heading">Team runs</h2>
          <ul>
            <li>{`Active ${runs.active} · Completed ${runs.completed}`}</li>
            <li>{`Delivered PRs ${runs.deliveredPrs}`}</li>
            <li>{`Credits ${usage.aiCredits ?? 'Not measured'}`}{#if usage.unmeasuredSessions}<span class="muted">{` (${usage.unmeasuredSessions} sessions not measured)`}</span>{/if}</li>
            {#if usage.premiumRequests !== null}<li>{`Premium requests ${usage.premiumRequests}`}</li>{/if}
          </ul>
        </section>
      {/if}
    {/if}
  {/if}
</ReportFrame>

<style>
  dl { display: flex; flex-wrap: wrap; align-items: center; gap: .65rem 1.65rem; margin: 0; padding: .8rem var(--space-4); border-bottom: 1px solid var(--line); background: var(--quiet); }
  dt { color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.4; }
  dd { margin: 0; font-size: var(--text-figure); font-weight: 680; line-height: 1.2; }
  p { margin: 0; padding: .4rem var(--space-4); }
  td, th { border-top: 1px solid var(--line); overflow-wrap: break-word; }
  table { width: 100%; border-collapse: collapse; font-variant-numeric: tabular-nums; text-align: left; }
  caption, td, th { padding: 5px var(--space-4); }
  caption { text-align: left; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  thead { color: var(--muted); background: var(--quiet); font-size: var(--text-label); line-height: 1.4; }
  thead th { font-weight: 650; }
  .statistics-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 22rem), 1fr)); gap: .8rem; padding: .6rem var(--space-4) var(--space-4); }
  .table-wrap { overflow-x: auto; border: 1px solid var(--line); border-radius: var(--radius); min-width: 0; }
  .team-runs { margin: 0 var(--space-4) var(--space-4); border: 1px solid var(--line); border-radius: var(--radius); min-width: 0; }
  .team-runs h2 { margin: 0; padding: 5px var(--space-4); font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .team-runs ul { display: flex; flex-wrap: wrap; gap: .25rem 1.5rem; margin: 0; padding: 5px var(--space-4); border-top: 1px solid var(--line); list-style: none; }
  .team-runs li { overflow-wrap: anywhere; }
  meter { display: block; width: 4rem; height: .45rem; }
  meter::-webkit-meter-bar { background: var(--quiet); border: 0; }
  meter::-webkit-meter-optimum-value { background: var(--action); }
  meter::-moz-meter-bar { background: var(--action); }
</style>
