<script lang="ts">
  import type { ApiDto } from '../../shared/api/schemas.js';
  import CreditsChart from '../overview/CreditsChart.svelte';
  import { accessProblem, readPortal } from '../portal-read.js';
  import {
    formatCreditsCompact, readRunsOverview, scopeOverview, timeRangeLabel, timeRanges, type RunsOverview, type TimeRange,
  } from '../runs/control-room-client.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import { scopeContextLabel } from '../work/scope-sync.js';
  import Coverage from '../shell/Coverage.svelte';
  import { useShell } from '../shell/context.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import SignedOutPanel from '../shell/SignedOutPanel.svelte';

  interface InsightsData { overview: RunsOverview | null; stats: ApiDto<'statistics'> | null }

  const shell = useShell();
  const uid = $props.id();
  const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
  const pct = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  const modelColors = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)'] as const;
  const colorAt = (index: number) => modelColors[Math.min(index, modelColors.length - 1)]!;

  let range = $state<TimeRange>('7d');
  const loader = createPageLoader<InsightsData>(
    async (signal) => {
      const [runsResult, statsResult] = await Promise.allSettled([
        readRunsOverview(range, signal, shell.scope),
        readPortal<ApiDto<'statistics'>>('/api/statistics', signal),
      ]);
      for (const r of [runsResult, statsResult]) {
        if (r.status === 'rejected' && accessProblem(r.reason) === 'AUTH_REQUIRED') throw r.reason;
      }
      const overview = runsResult.status === 'fulfilled' ? runsResult.value : null;
      const stats = statsResult.status === 'fulfilled' ? statsResult.value : null;
      if (!overview && !stats) throw new Error('unavailable');
      return { data: { overview, stats } };
    },
    'Insights could not be loaded. Try again.',
    { watchScope: true, pollMs: 30_000 },
  );

  const context = $derived.by(() => {
    const overview = loader.data?.overview ?? null;
    const stats = loader.data?.stats ?? null;
    const uncheckedCount = (overview?.unchecked ?? stats?.unchecked ?? []).length;
    const checkedCount = (overview?.repositories ?? stats?.repositories ?? []).length;
    return `${timeRangeLabel(range)} · ${scopeContextLabel(shell.scope, shell.scopeName, checkedCount, checkedCount + uncheckedCount)}`;
  });

  function buildRepoBreakdown(overview: RunsOverview | null, stats: ApiDto<'statistics'> | null) {
    const map = new Map<string, {
      repoId: string; name: string; activeRuns: number; completedRuns: number; deliveredPrs: number;
      failedRuns: number; credits: number | null; unmeasured: number; completedTasks: number;
    }>();
    for (const repo of stats?.repositories ?? []) {
      map.set(repo.repoId, {
        repoId: repo.repoId, name: repo.name, activeRuns: 0, completedRuns: 0, deliveredPrs: repo.draftPrs,
        failedRuns: repo.failed, credits: repo.credits.measured, unmeasured: repo.credits.unmeasuredTasks, completedTasks: repo.completed,
      });
    }
    for (const run of overview?.runs ?? []) {
      const current = map.get(run.repoId) ?? {
        repoId: run.repoId, name: run.repoName, activeRuns: 0, completedRuns: 0, deliveredPrs: 0,
        failedRuns: 0, credits: null, unmeasured: 0, completedTasks: 0,
      };
      if (run.state === 'completed') { current.completedRuns += 1; current.deliveredPrs += 1; }
      else if (run.state === 'failed') current.failedRuns += 1;
      else if (run.state !== 'stopped' && run.state !== 'rejected') current.activeRuns += 1;
      if (run.usage.measured !== null) current.credits = Math.round(((current.credits ?? 0) + run.usage.measured) * 100) / 100;
      current.unmeasured += run.usage.unmeasuredSessions;
      map.set(run.repoId, current);
    }
    const items = [...map.values()];
    return shell.scope === null ? items : items.filter((r) => r.repoId === shell.scope);
  }

  function onRangeChange(event: Event) {
    range = (event.currentTarget as HTMLSelectElement).value as TimeRange;
    void loader.load();
  }
</script>

<div class="insights-page">
  <PageHeader title="Insights" {context}>
    {#snippet controls()}
      <label class="sr-only" for={`${uid}-range`}>Date range</label>
      <select id={`${uid}-range`} value={range} onchange={onRangeChange}>
        {#each timeRanges as option (option.id)}
          <option value={option.id}>{option.label}</option>
        {/each}
      </select>
    {/snippet}
    {#snippet actions()}
      <button type="button" onclick={() => void loader.load()} disabled={loader.loading}>Refresh</button>
    {/snippet}
  </PageHeader>

  {#if loader.signedOut}
    <SignedOutPanel
      heading="Sign in to view factory insights"
      detail="Sign in with GitHub in Settings to inspect measured AI credits, model usage, merged pull requests, and friction signals."
    />
  {:else if loader.errorText && !loader.data}
    <div class="sheet state-panel">
      <p class="state-heading">Insights are unavailable</p>
      <p class="muted">{loader.errorText}</p>
      <button type="button" class="primary" onclick={() => void loader.load()}>Retry</button>
    </div>
  {:else if loader.loading && !loader.data}
    <div class="sheet state-panel" aria-busy="true"><p class="muted">Loading insights…</p></div>
  {:else if loader.data}
    {@const overview = loader.data.overview}
    {@const stats = loader.data.stats}
    {@const scoped = overview ? scopeOverview(overview, shell.scope, true) : null}
    {@const unchecked = overview?.unchecked ?? stats?.unchecked ?? []}
    {@const checkedCount = (overview?.repositories ?? stats?.repositories ?? []).length}
    {@const totalModelCredits = (overview?.summary.models ?? []).reduce((sum, item) => sum + (item.credits ?? 0), 0)}
    {@const repoBreakdown = buildRepoBreakdown(overview, stats)}
    {@const maxDelivered = Math.max(1, ...repoBreakdown.map((r) => r.deliveredPrs + r.completedTasks))}
    <Coverage {unchecked} checked={checkedCount} onChecked={() => void loader.load()} />

    {@const s = scoped?.summary}
    <section class="sheet summary-strip" aria-label="Insights summary" data-numeric>
      <div class="metric">
        <span class="metric-label">Runs in flight</span>
        <span class="metric-value">{s ? s.runsInFlight : (stats?.runs?.active ?? 0)}</span>
        <span class="metric-sub muted">{s ? `${s.activeSessions} sessions working` : 'active right now'}</span>
      </div>
      <div class="metric">
        <span class="metric-label">PRs opened</span>
        <span class="metric-value">{s ? s.prsOpened : (stats?.draftPrs ?? 0)}</span>
        <span class="metric-sub muted">{timeRangeLabel(range).toLowerCase()}</span>
      </div>
      <div class="metric">
        <span class="metric-label">PRs merged</span>
        <span class="metric-value">{s ? s.prsMerged : (stats?.runs?.deliveredPrs ?? 0)}</span>
        <span class="metric-sub muted">{s ? `${s.prsClosedUnmerged} closed unmerged` : 'delivered'}</span>
      </div>
      <div class="metric">
        <span class="metric-label">Measured credits</span>
        <span class="metric-value">{s ? formatCreditsCompact(s.credits) : (stats?.credits.measured === null || stats?.credits.measured === undefined ? '—' : fmt.format(stats.credits.measured))}</span>
        <span class="metric-sub muted">
          {s && s.credits.unmeasuredSessions > 0 ? `${s.credits.unmeasuredSessions} sessions not reporting` : 'never estimated'}
        </span>
      </div>
      <div class="metric">
        <span class="metric-label">Credits per merged PR</span>
        <span class="metric-value">{s && s.medianCreditsPerMergedPr.value !== null ? fmt.format(s.medianCreditsPerMergedPr.value) : '—'}</span>
        <span class="metric-sub muted">{s && s.medianCreditsPerMergedPr.sampleSize > 0 ? `median · n = ${s.medianCreditsPerMergedPr.sampleSize}` : 'not measured yet'}</span>
      </div>
      <div class="metric">
        <span class="metric-label">Completed tasks</span>
        <span class="metric-value">{stats?.completed ?? 0}</span>
        <span class="metric-sub muted">{`${stats?.failed ?? 0} failed · ${stats?.stopped ?? 0} stopped`}</span>
      </div>
    </section>

    {#if overview}
      <div class="charts-grid">
        <CreditsChart days={overview.summary.dailyCredits} totalUnmeasured={overview.summary.credits.unmeasuredSessions} />

        <section class="sheet" aria-labelledby={`${uid}-models`}>
          <div class="card-head"><h2 id={`${uid}-models`}>Models used</h2></div>
          <div class="card-body">
            {#if overview.summary.models.length === 0}
              <p class="muted zero-copy">No model sessions recorded in this period.</p>
            {:else}
              {#if totalModelCredits > 0}
                <div class="model-bar" aria-hidden="true">
                  {#each overview.summary.models.slice(0, 4) as item, index (`${item.model}:${item.role}:${item.source}`)}
                    {#if item.credits !== null && item.credits > 0}
                      <span class="model-seg" style:flex-grow={item.credits} style:background={colorAt(index)}></span>
                    {/if}
                  {/each}
                </div>
              {/if}
              <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
              <div class="table-wrap" tabindex="0" role="region" aria-labelledby={`${uid}-models`}>
                <table class="data-table" data-numeric>
                  <thead>
                    <tr><th scope="col">Model</th><th scope="col">Source</th><th scope="col">Sessions</th><th scope="col">Credits</th></tr>
                  </thead>
                  <tbody>
                    {#each overview.summary.models as item, index (`${item.model}:${item.role}:${item.source}`)}
                      {@const share = totalModelCredits > 0 && item.credits !== null ? ` (${pct.format((item.credits / totalModelCredits) * 100)}%)` : ''}
                      <tr>
                        <td>
                          <span class="swatch" style:background={colorAt(index)} aria-hidden="true"></span>
                          <span>{` ${item.model}`}</span>
                          <span class="muted cap">{` · ${item.role}`}</span>
                        </td>
                        <td class="muted">{item.source === 'chosen' ? 'Chosen' : 'Picked by GitHub'}</td>
                        <td>{item.sessions}</td>
                        <td>{`${item.credits === null ? '—' : fmt.format(item.credits)}${share}`}</td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
            {/if}
          </div>
        </section>

        <section class="sheet" aria-labelledby={`${uid}-friction`}>
          <div class="card-head"><h2 id={`${uid}-friction`}>Where agents struggled</h2></div>
          <ul class="friction-list" data-numeric>
            <li><a href="/runs?rounds=max">Runs that used every review round</a><strong>{overview.summary.friction.usedAllReviewRounds}</strong></li>
            <li><a href="/runs?checks=failed">Failed check runs on agent PRs</a><strong>{overview.summary.friction.failedChecks}</strong></li>
            <li><a href="/runs?needs=1">Questions asked by agents</a><strong>{overview.summary.friction.agentQuestions}</strong></li>
            <li><a href="/runs">Plans sent back for changes</a><strong>{overview.summary.friction.planRevisionsRequested}</strong></li>
            <li><a href="/runs">Sessions that strayed from plan</a><strong>{overview.summary.friction.strayChanges}</strong></li>
            <li><a href="/runs">Piece retries</a><strong>{overview.summary.friction.retries}</strong></li>
          </ul>
        </section>
      </div>
    {/if}

    <div class="tables-grid">
      <section class="sheet" aria-labelledby={`${uid}-repos`}>
        <div class="card-head"><h2 id={`${uid}-repos`}>Repository outcomes</h2></div>
        {#if repoBreakdown.length === 0}
          <p class="empty-copy muted">No repository outcomes recorded yet.</p>
        {:else}
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="table-wrap" tabindex="0" role="region" aria-labelledby={`${uid}-repos`}>
            <table class="data-table" data-numeric>
              <thead>
                <tr>
                  <th scope="col">Repository</th>
                  <th scope="col">Active runs</th>
                  <th scope="col">Completed</th>
                  <th scope="col">Delivered PRs</th>
                  <th scope="col">Failed</th>
                  <th scope="col">Credits</th>
                </tr>
              </thead>
              <tbody>
                {#each repoBreakdown as repo (repo.repoId)}
                  <tr>
                    <th scope="row">{repo.name}</th>
                    <td>{repo.activeRuns}</td>
                    <td>
                      {repo.completedRuns + repo.completedTasks}
                      <meter aria-label={`Delivered volume for ${repo.name}`} min="0" max={maxDelivered} value={repo.deliveredPrs + repo.completedTasks}></meter>
                    </td>
                    <td>{repo.deliveredPrs}</td>
                    <td>{repo.failedRuns}</td>
                    <td>{formatCreditsCompact({ measured: repo.credits, unmeasuredSessions: repo.unmeasured })}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        {/if}
      </section>

      {#if stats && stats.weekly.length > 0 && shell.scope === null}
        {@const weeks = stats.weekly.toSorted((left, right) => left.weekStart.localeCompare(right.weekStart))}
        <section class="sheet" aria-labelledby={`${uid}-weekly`}>
          <div class="card-head"><h2 id={`${uid}-weekly`}>Weekly task outcomes</h2></div>
          <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
          <div class="table-wrap" tabindex="0" role="region" aria-labelledby={`${uid}-weekly`}>
            <table class="data-table" data-numeric>
              <thead>
                <tr><th scope="col">Week</th><th scope="col">Completed</th><th scope="col">Credits</th></tr>
              </thead>
              <tbody>
                {#each weeks as week (week.weekStart)}
                  <tr>
                    <th scope="row">{week.weekStart}</th>
                    <td>{week.completed ?? 'Not measured'}</td>
                    <td>{week.credits === null ? 'Not measured' : fmt.format(week.credits)}</td>
                  </tr>
                {/each}
              </tbody>
            </table>
          </div>
        </section>
      {/if}
    </div>
  {/if}
</div>

<style>
  .insights-page { display: grid; gap: var(--space-4); }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .summary-strip { display: grid; grid-template-columns: repeat(6, minmax(0, 1fr)); }
  .metric { display: grid; align-content: start; gap: 2px; padding: var(--space-3) var(--space-4); border-inline-start: 1px solid var(--line); }
  .metric:first-child { border-inline-start: 0; }
  .metric-label { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .metric-value { font-size: var(--text-figure); font-weight: 680; line-height: 1.2; }
  .metric-sub { font-size: var(--text-label); }

  .charts-grid { display: grid; grid-template-columns: 280px minmax(0, 1.35fr) 280px; gap: var(--space-4); align-items: start; }
  .tables-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 380px), 1fr)); gap: var(--space-4); align-items: start; }
  .card-head { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-3) var(--space-4); border-block-end: 1px solid var(--line); }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .card-body { display: grid; gap: var(--space-3); padding: var(--space-4); }
  .zero-copy, .empty-copy { margin: 0; padding: var(--space-4); }
  .card-body .zero-copy { padding: 0; }
  .model-bar { display: flex; block-size: 8px; gap: 2px; border-radius: 2px; overflow: hidden; }
  .model-seg { min-inline-size: 4px; border-radius: 1px; }
  .swatch { display: inline-block; inline-size: 8px; block-size: 8px; border-radius: 2px; vertical-align: middle; }
  .cap { text-transform: capitalize; }

  .friction-list { margin: 0; padding: 0; list-style: none; }
  .friction-list li { display: flex; align-items: center; justify-content: space-between; gap: var(--space-3); padding: 8px var(--space-4); border-block-start: 1px solid var(--line); }
  .friction-list li:first-child { border-block-start: 0; }
  .friction-list a { color: var(--ink); text-decoration: none; }
  .friction-list a:hover { color: var(--link); text-decoration: underline; }

  .table-wrap { overflow-x: auto; }
  .data-table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .data-table th, .data-table td { padding: 6px var(--space-3); border-block-start: 1px solid var(--line); white-space: nowrap; }
  .data-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  meter { display: inline-block; inline-size: 3.5rem; block-size: .4rem; margin-inline-start: var(--space-2); vertical-align: middle; }
  meter::-webkit-meter-bar { background: var(--quiet); border: 0; }
  meter::-webkit-meter-optimum-value { background: var(--action); }
  meter::-moz-meter-bar { background: var(--action); }

  @media (max-width: 1279.98px) {
    .summary-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .metric:nth-child(4) { border-inline-start: 0; }
    .metric:nth-child(n + 4) { border-block-start: 1px solid var(--line); }
    .charts-grid { grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); }
  }
  @media (max-width: 767.98px) {
    .summary-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .metric:nth-child(odd) { border-inline-start: 0; }
    .metric:nth-child(n + 3) { border-block-start: 1px solid var(--line); }
  }
</style>
