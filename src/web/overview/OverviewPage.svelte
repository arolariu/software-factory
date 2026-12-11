<script lang="ts">
  import When from '../format/When.svelte';
  import {
    conflictStageLabel, formatCreditsCompact, isMirroredRun, mirroredDeviceLabel, pendingFamily, pipelineStages, pullStatusChip, readRunsOverview, runProgressRank, scopeOverview,
    stageLabel, timeRangeLabel, timeRanges, type ControlRoomRun, type RunStage, type RunsOverview, type TimeRange,
  } from '../runs/control-room-client.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import PiecesBar from '../runs/PiecesBar.svelte';
  import { plural, scopeContextLabel } from '../work/scope-sync.js';
  import Coverage from '../shell/Coverage.svelte';
  import { useShell } from '../shell/context.js';
  import { icons } from '../shell/icons.js';
  import PageHeader from '../shell/PageHeader.svelte';
  import SignedOutPanel from '../shell/SignedOutPanel.svelte';
  import { runStatus } from '../status/families.js';
  import StatusChip from '../status/StatusChip.svelte';
  import CreditsChart from './CreditsChart.svelte';

  const {
    connectionsCount = null,
    copilotCount = null,
  }: {
    connectionsCount?: number | null;
    copilotCount?: number | null;
  } = $props();

  const shell = useShell();
  const uid = $props.id();
  const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
  const pct = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  const modelColors = ['var(--chart-1)', 'var(--chart-2)', 'var(--chart-3)', 'var(--chart-4)'] as const;
  const colorAt = (index: number) => modelColors[Math.min(index, modelColors.length - 1)]!;

  let range = $state<TimeRange>('7d');
  let selectedStage = $state<RunStage | null>(null);
  const loader = createPageLoader<RunsOverview>(
    async (signal) => ({ data: await readRunsOverview(range, signal, shell.scope) }),
    'Overview data could not be loaded. Try again.',
    { watchScope: true, pollMs: 30_000 },
  );

  const context = $derived.by(() => {
    const uncheckedCount = loader.data ? loader.data.unchecked.length : 0;
    const checkedCount = loader.data ? loader.data.repositories.length : 0;
    const scopeText = scopeContextLabel(shell.scope, shell.scopeName, checkedCount, checkedCount + uncheckedCount);
    return `${timeRangeLabel(range)} · ${scopeText} · your runs only`;
  });

  function settledConflict(run: ControlRoomRun): string | null {
    const outcome = run.conflictStage?.outcome;
    return outcome === 'skipped' || outcome === 'resolved' ? conflictStageLabel(run.conflictStage) : null;
  }

  function runChip(run: ControlRoomRun) {
    if (run.pendingItems.length > 0) {
      const first = run.pendingItems[0]!;
      const conflict = first.type === 'merge_ready' ? settledConflict(run) : null;
      return {
        family: pendingFamily(first.kind),
        label: conflict === null ? first.label : `${first.label} · ${conflict}`,
      };
    }
    const base = runStatus(run.state);
    const conflict = run.state === 'ready_for_review' || run.state === 'waiting_for_merge' ? settledConflict(run) : null;
    if (conflict !== null) return { family: base.family, label: `${base.label} · ${conflict}` };
    if (run.state === 'working' && run.pieces.length > 0) {
      const active = run.pieces.find((p) => p.state === 'implementing' || p.state === 'in_review' || p.state === 'revising');
      if (active) {
        return {
          family: 'working' as const,
          label: `${active.state === 'in_review' ? 'Reviewing' : 'Building'} · piece ${active.ordinal} of ${run.pieces.length}`,
        };
      }
    }
    return base;
  }

  function onRangeChange(event: Event) {
    range = (event.currentTarget as HTMLSelectElement).value as TimeRange;
    void loader.load();
  }
</script>

<div class="overview-page">
  <PageHeader title="Overview" {context}>
    {#snippet controls()}
      <label class="sr-only" for={`${uid}-range`}>Date range</label>
      <select id={`${uid}-range`} value={range} onchange={onRangeChange}>
        {#each timeRanges as option (option.id)}
          <option value={option.id}>{option.label}</option>
        {/each}
      </select>
    {/snippet}
    {#snippet actions()}
      <a class="control-link" href="/issues?new=1">✨ New work item</a>
      <a class="primary" href="/runs">🚀 Open runs</a>
    {/snippet}
  </PageHeader>

  {#if loader.signedOut}
    <SignedOutPanel />
  {:else if loader.errorText && !loader.data}
    <div class="sheet state-panel">
      <p class="state-heading">Overview is unavailable</p>
      <p class="muted">{loader.errorText}</p>
      <button type="button" class="primary" onclick={() => void loader.load()}>Retry</button>
    </div>
  {:else if !loader.data}
    <div class="sheet summary-strip" aria-busy="true" aria-label="Loading overview metrics">
      {#each [0, 1, 2, 3, 4, 5] as slot (slot)}
        <div class="metric">
          <span class="metric-label muted">Loading…</span>
          <span class="metric-value muted">—</span>
        </div>
      {/each}
    </div>
  {:else}
    {@const overview = loader.data}
    {@const scoped = scopeOverview(overview, shell.scope)}
    {@const unchecked = overview.unchecked}
    {@const checkedCount = overview.repositories.length}
    {@const s = scoped.summary}
    {@const stageCounts = pipelineStages.map((stage) => ({ ...stage, count: scoped.inFlight.filter((run) => run.stage === stage.id).length }))}
    {@const heldCount = scoped.inFlight.filter((run) => run.stage === 'held').length}
    {@const visibleInFlight = scoped.inFlight
      .filter((run) => selectedStage === null || run.stage === selectedStage)
      .toSorted((left, right) => runProgressRank(right) - runProgressRank(left) || right.updatedAt.localeCompare(left.updatedAt))
      .slice(0, 8)}
    {@const totalModelCredits = overview.summary.models.reduce((sum, item) => sum + (item.credits ?? 0), 0)}
    {@const sparkMax = Math.max(1, ...overview.summary.dailyRunsInFlight.map((d) => d.count))}
    {@const showOnboarding = (connectionsCount === 0 && overview.runs.length === 0) || copilotCount === 0}
    {#if loader.errorText}
      <p class="notice" role="alert">{loader.errorText} <button type="button" class="quiet-action" onclick={() => void loader.load()}>Retry</button></p>
    {/if}

    <Coverage {unchecked} checked={checkedCount} onChecked={() => void loader.load()} />

    {#if showOnboarding}
      {@const reposReady = (connectionsCount ?? 0) > 0}
      {@const copilotReady = (copilotCount ?? 0) > 0}
      <section class="sheet onboarding" aria-labelledby={`${uid}-setup`}>
        <div class="section-head">
          <h2 id={`${uid}-setup`}>Finish setting up your factory</h2>
          <a class="more" href="/settings">Open Settings →</a>
        </div>
        <ol class="steps">
          <li class:done={reposReady}>
            <span class="step-mark" aria-hidden="true">{reposReady ? '✓' : '1'}</span>
            <div>
              <strong>Connect a repository</strong>
              <p class="muted">Link a GitHub or Azure DevOps repository in Settings › Repository.</p>
            </div>
            <a class="control-link" href="/settings/repository">{reposReady ? 'Connected' : 'Connect'}</a>
          </li>
          <li class:done={copilotReady}>
            <span class="step-mark" aria-hidden="true">{copilotReady ? '✓' : '2'}</span>
            <div>
              <strong>Link your Copilot account</strong>
              <p class="muted">Authorize Copilot so runs can plan, implement, and review pull requests.</p>
            </div>
            <a class="control-link" href="/settings/copilot">{copilotReady ? 'Linked' : 'Link Copilot'}</a>
          </li>
          <li>
            <span class="step-mark" aria-hidden="true">3</span>
            <div>
              <strong>Sync and start your first run</strong>
              <p class="muted">Open Issues, sync your repository, and start a run from any open issue.</p>
            </div>
            <a class="control-link" href="/issues">Open Issues</a>
          </li>
        </ol>
      </section>
    {/if}

    <section class="sheet summary-strip" aria-label="Factory summary" data-numeric>
      <div class="metric">
        <span class="metric-label">Runs in flight</span>
        <div class="metric-row">
          <span class="metric-value">{s.runsInFlight}</span>
          <svg class="sparkline" viewBox="0 0 56 18" aria-hidden="true">
            {#each overview.summary.dailyRunsInFlight as point, idx (point.date)}
              {@const h = Math.max(2, Math.round((point.count / sparkMax) * 16))}
              <rect x={idx * 8} y={18 - h} width="5" height={h} rx="1" fill="var(--chart-1)" opacity={idx === overview.summary.dailyRunsInFlight.length - 1 ? 1 : 0.65} />
            {/each}
          </svg>
        </div>
        <span class="metric-sub muted">{plural(s.activeSessions, 'session working', 'sessions working')}</span>
      </div>

      <div class="metric">
        <span class="metric-label">Need you</span>
        <span class="metric-value" class:decision-ink={s.needsYouHasDecision && s.needsYouRuns > 0}>
          {unchecked.length > 0 && s.needsYouRuns > 0 ? `≥ ${s.needsYouRuns}` : s.needsYouRuns}
        </span>
        <span class="metric-sub muted">
          {#if s.oldestWaitAt}oldest <When at={s.oldestWaitAt} />{:else}nothing waiting{/if}
        </span>
      </div>

      <div class="metric">
        <span class="metric-label">PRs opened</span>
        <span class="metric-value">{s.prsOpened}</span>
        <span class="metric-sub muted">{timeRangeLabel(range).toLowerCase()}</span>
      </div>

      <div class="metric">
        <span class="metric-label">PRs merged</span>
        <span class="metric-value">{s.prsMerged}</span>
        <span class="metric-sub muted">{`${s.prsClosedUnmerged} closed unmerged`}</span>
      </div>

      <div class="metric">
        <span class="metric-label">Credits</span>
        <span class="metric-value" title={s.credits.measured === null ? 'Not yet measured' : undefined}>
          {formatCreditsCompact(s.credits)}
        </span>
        <span class="metric-sub muted">
          {s.credits.unmeasuredSessions > 0 ? `${s.credits.unmeasuredSessions} not reporting` : s.credits.measured === null ? 'not measured yet' : 'all sessions reported'}
        </span>
      </div>

      <div class="metric">
        <span class="metric-label">Credits per merged PR</span>
        <span class="metric-value" title={s.medianCreditsPerMergedPr.value === null ? 'Not yet measured' : undefined}>
          {s.medianCreditsPerMergedPr.value === null ? '—' : fmt.format(s.medianCreditsPerMergedPr.value)}
        </span>
        <span class="metric-sub muted">
          {s.medianCreditsPerMergedPr.sampleSize > 0 ? `median · n = ${s.medianCreditsPerMergedPr.sampleSize}` : 'not measured yet'}
        </span>
      </div>
    </section>

    <div class="pipeline-strip" role="group" aria-label="Filter runs in flight by stage">
      <button type="button" class="stage-btn" aria-pressed={selectedStage === null} onclick={() => { selectedStage = null; }}>
        <span>All in flight</span>
        <span class="stage-count" data-numeric>{scoped.inFlight.length}</span>
      </button>
      {#each stageCounts as stage (stage.id)}
        <button type="button" class="stage-btn" aria-pressed={selectedStage === stage.id}
          onclick={() => { selectedStage = selectedStage === stage.id ? null : stage.id; }}>
          <span>{stage.label}</span>
          <span class="stage-count" data-numeric>{stage.count}</span>
        </button>
      {/each}
      {#if heldCount > 0}
        <button type="button" class="stage-btn" aria-pressed={selectedStage === 'held'}
          onclick={() => { selectedStage = selectedStage === 'held' ? null : 'held'; }}>
          <span>Held</span>
          <span class="stage-count" data-numeric>{heldCount}</span>
        </button>
      {/if}
    </div>

    <div class="columns">
      <div class="primary-col">
        <section class="sheet queue-card" aria-labelledby={`${uid}-needs`}>
          <div class="section-head">
            <div class="head-title">
              <h2 id={`${uid}-needs`}>Needs you</h2>
              {#if scoped.queue.length > 0}
                <span class="count-badge" data-decision={String(s.needsYouHasDecision)} data-numeric>{scoped.queue.length}</span>
              {/if}
            </div>
            <a class="more" href="/runs?needs=1">Open queue →</a>
          </div>
          {#if scoped.otherNeedsYouRuns > 0}
            <p class="notice cross-scope">
              {`${plural(scoped.otherNeedsYouRuns, 'more run needs', 'more runs need')} you in other repositories.`}
              <button type="button" class="quiet-action" onclick={() => shell.setScope(null)}>Show all repositories</button>
            </p>
          {/if}
          {#if scoped.queue.length === 0}
            <p class="calm-empty muted">✨ Nothing needs you right now.</p>
          {:else}
            <ul class="queue-list compact-list">
              {#each scoped.queue as entry (`${entry.run.runId}:${entry.item.id}`)}
                {@const btnClass = entry.item.kind === 'decision' ? 'primary action-btn' : 'control-link action-btn'}
                <li class="queue-row">
                  <span class="queue-chips">
                    <StatusChip status={{ family: pendingFamily(entry.item.kind), label: entry.item.label }} />
                    {#if isMirroredRun(entry.run.ownership, entry.run.state)}
                      <span class="chip mirrored-badge">{mirroredDeviceLabel(entry.run.ownership)}</span>
                    {/if}
                  </span>
                  <a class="run-title" href={`/runs/${encodeURIComponent(entry.run.runId)}`}>
                    <span class="issue-key" data-numeric>{`#${entry.run.workItemKey}`}</span>
                    <span>{entry.run.title}</span>
                  </a>
                  <span class="detail muted">{entry.item.detail}</span>
                  <span class="age muted"><When at={entry.item.since} /></span>
                  {#if entry.external}
                    <a class={btnClass} href={entry.href} target="_blank" rel="noreferrer">
                      <span>{entry.item.actionLabel}</span>
                      <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
                    </a>
                  {:else}
                    <a class={btnClass} href={entry.href}>{entry.item.actionLabel}</a>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        </section>

        <section class="sheet runs-card" aria-labelledby={`${uid}-runs`}>
          <div class="section-head">
            <div class="head-title">
              <h2 id={`${uid}-runs`}>Runs in flight</h2>
              <span class="muted count-plain" data-numeric>{selectedStage === null ? String(visibleInFlight.length) : `${visibleInFlight.length} · ${stageLabel(selectedStage)}`}</span>
            </div>
            <a class="more" href={selectedStage ? `/runs?stage=${selectedStage}` : '/runs'}>All runs →</a>
          </div>
          {#if visibleInFlight.length === 0}
            <div class="empty-runs">
              <p class="muted">
                {selectedStage === null ? 'No runs in flight right now.' : `No runs in ${stageLabel(selectedStage).toLowerCase()} right now.`}
              </p>
              {#if selectedStage !== null}
                <button type="button" class="quiet-action" onclick={() => { selectedStage = null; }}>Show all stages</button>
              {:else}
                <a class="control-link" href="/issues">Start a run from Issues</a>
              {/if}
            </div>
          {:else}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
            <div class="table-wrap compact-list" tabindex="0" role="region" aria-labelledby={`${uid}-runs`}>
              <table class="runs-table" data-numeric>
                <thead>
                  <tr>
                    <th scope="col">Run</th>
                    <th scope="col">Title</th>
                    {#if shell.scope === null}<th scope="col">Repository</th>{/if}
                    <th scope="col">Stage</th>
                    <th scope="col">Pieces</th>
                    <th scope="col">PR</th>
                    <th scope="col">Credits</th>
                    <th scope="col">Age</th>
                  </tr>
                </thead>
                <tbody>
                  {#each visibleInFlight as run (run.runId)}
                    <tr>
                      <td class="mono-cell">{`#${run.workItemKey}`}</td>
                      <td class="title-cell">
                        <a href={`/runs/${encodeURIComponent(run.runId)}`}>{run.title}</a>
                      </td>
                      {#if shell.scope === null}<td class="muted repo-cell">{run.repoName}</td>{/if}
                      <td>
                        <StatusChip status={runChip(run)} />
                        {#if isMirroredRun(run.ownership, run.state)}
                          <span class="chip mirrored-badge">{mirroredDeviceLabel(run.ownership)}</span>
                        {/if}
                      </td>
                      <td><PiecesBar pieces={run.pieces} /></td>
                      <td class="pr-cell">
                        {#if run.pull}
                          <a href={run.pull.url} target="_blank" rel="noreferrer">{`#${run.pull.number}`}</a>
                          <span class="muted">{pullStatusChip(run.pull.status)}</span>
                        {:else}
                          <span class="muted">—</span>
                        {/if}
                      </td>
                      <td title={run.usage.measured === null ? 'Not yet measured' : undefined}>{formatCreditsCompact(run.usage)}</td>
                      <td class="muted"><When at={run.updatedAt} /></td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}
        </section>
      </div>

      <aside class="side-col" aria-label="Usage and friction insights">
        <CreditsChart days={overview.summary.dailyCredits} totalUnmeasured={overview.summary.credits.unmeasuredSessions}
          moreHref="/insights" />

        <section class="sheet side-card" aria-labelledby={`${uid}-models`}>
          <div class="section-head">
            <h2 id={`${uid}-models`}>Models used</h2>
          </div>
          <div class="side-body">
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
              <ul class="metric-list" data-numeric>
                {#each overview.summary.models as item, index (`${item.model}:${item.role}:${item.source}`)}
                  {@const share = totalModelCredits > 0 && item.credits !== null ? `${pct.format((item.credits / totalModelCredits) * 100)}%` : ''}
                  <li>
                    <span class="model-info">
                      <span class="swatch" style:background={colorAt(index)} aria-hidden="true"></span>
                      <span class="model-name">{item.model}</span>
                      <span class="muted">{`· ${item.role} · ${item.source === 'chosen' ? 'chosen' : item.source === 'provider' ? 'picked by GitHub' : item.source === 'configured' ? 'configured' : 'source unknown'}`}</span>
                    </span>
                    <span class="model-nums">
                      {#if share}<span class="muted">{share}</span>{/if}
                      <strong>{item.credits === null ? '—' : fmt.format(item.credits)}</strong>
                    </span>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        </section>

        <section class="sheet side-card" aria-labelledby={`${uid}-friction`}>
          <div class="section-head">
            <h2 id={`${uid}-friction`}>Where agents struggled</h2>
          </div>
          <ul class="friction-list" data-numeric>
            <li>
              <a href="/runs?rounds=max">Runs that used every review round</a>
              <strong>{overview.summary.friction.usedAllReviewRounds}</strong>
            </li>
            <li>
              <a href="/runs?checks=failed">Failed check runs on agent PRs</a>
              <strong>{overview.summary.friction.failedChecks}</strong>
            </li>
            <li>
              <a href="/runs?needs=1">Questions asked by agents</a>
              <strong>{overview.summary.friction.agentQuestions}</strong>
            </li>
            <li>
              <a href="/runs">Plans sent back for changes</a>
              <strong>{overview.summary.friction.planRevisionsRequested}</strong>
            </li>
            <li>
              <a href="/runs">Sessions that strayed from plan</a>
              <strong>{overview.summary.friction.strayChanges}</strong>
            </li>
            <li>
              <a href="/runs">Piece retries</a>
              <strong>{overview.summary.friction.retries}</strong>
            </li>
          </ul>
        </section>
      </aside>
    </div>
  {/if}
</div>

<style>
  .overview-page { display: grid; gap: var(--space-4); }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .summary-strip {
    display: grid;
    grid-template-columns: repeat(6, minmax(0, 1fr));
  }
  .metric {
    display: grid;
    align-content: start;
    gap: 2px;
    padding: var(--space-3) var(--space-4);
    border-inline-start: 1px solid var(--line);
  }
  .metric:first-child { border-inline-start: 0; }
  .metric-label { color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.35; }
  .metric-row { display: flex; align-items: baseline; gap: var(--space-3); }
  .metric-value { font-size: var(--text-figure); font-weight: 680; line-height: 1.2; color: var(--ink); }
  .metric-value.decision-ink { color: var(--amber-ink); }
  .metric-sub { font-size: var(--text-label); line-height: 1.35; }
  .sparkline { inline-size: 56px; block-size: 18px; flex: none; }

  .pipeline-strip {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  .stage-btn {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-height: var(--target);
    padding: 0 var(--space-3);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--ink);
    font-size: var(--text-label);
    font-weight: 600;
  }
  .stage-btn:hover { background: var(--quiet); }
  .stage-btn[aria-pressed='true'] { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .stage-count { color: var(--muted); font-weight: 700; }
  .stage-btn[aria-pressed='true'] .stage-count { color: var(--action-hover); }

  .columns {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 332px;
    align-items: start;
    gap: var(--space-4);
  }
  .primary-col, .side-col { display: grid; gap: var(--space-4); min-inline-size: 0; }

  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-block-end: 1px solid var(--line);
  }
  .head-title { display: flex; align-items: center; gap: var(--space-2); min-inline-size: 0; }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .count-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-inline-size: 20px;
    padding: 0 6px;
    border-radius: var(--radius);
    border: 1px solid var(--stroke);
    background: var(--surface);
    color: var(--ink);
    font-size: var(--text-label);
    font-weight: 700;
  }
  .count-badge[data-decision='true'] { border-color: transparent; background: var(--amber-fill); color: var(--amber-ink); }
  .count-plain { font-size: var(--text-label); font-weight: 600; }
  .more { font-size: var(--text-label); font-weight: 600; text-decoration: none; white-space: nowrap; }
  .more:hover { text-decoration: underline; }

  .cross-scope { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .calm-empty { margin: 0; padding: var(--space-4); }
  .queue-list { margin: 0; padding: 0; list-style: none; }
  .queue-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1.4fr) minmax(0, 1fr) auto auto;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-4);
    border-block-start: 1px solid var(--line);
  }
  .queue-row:first-child { border-block-start: 0; }
  .queue-chips { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
  .run-title {
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
    min-inline-size: 0;
    color: var(--ink);
    font-weight: 600;
    text-decoration: none;
  }
  .run-title span:last-child { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .run-title:hover { color: var(--link); text-decoration: underline; }
  .issue-key { flex: none; font: var(--text-label)/1.4 var(--mono); color: var(--muted); }
  .detail { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: var(--text-label); }
  .age { font-size: var(--text-label); white-space: nowrap; }
  .action-btn { white-space: nowrap; padding-inline: var(--space-3); font-size: var(--text-label); }
  .ext-icon { inline-size: 13px; block-size: 13px; }

  .empty-runs { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-4); }
  .empty-runs p { margin: 0; }
  .table-wrap { overflow-x: auto; }
  .runs-table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .runs-table th, .runs-table td { padding: 6px var(--space-2); border-block-start: 1px solid var(--line); vertical-align: middle; white-space: nowrap; }
  .runs-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .runs-table tbody tr:hover { background: var(--quiet); }
  .mono-cell { font: var(--text-label)/1.4 var(--mono); color: var(--muted); }
  .title-cell { white-space: normal; min-inline-size: 130px; max-inline-size: 205px; }
  .title-cell a { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--ink); font-weight: 600; text-decoration: none; }
  .title-cell a:hover { color: var(--link); text-decoration: underline; }
  .repo-cell { max-inline-size: 120px; overflow: hidden; text-overflow: ellipsis; }
  .pr-cell { display: flex; align-items: baseline; gap: var(--space-1); }

  .side-body { display: grid; gap: var(--space-3); padding: var(--space-4); }
  .zero-copy { margin: 0; }
  .model-bar { display: flex; block-size: 8px; gap: 2px; border-radius: 2px; overflow: hidden; }
  .model-seg { min-inline-size: 4px; border-radius: 1px; }
  .metric-list, .friction-list { margin: 0; padding: 0; list-style: none; }
  .metric-list { display: grid; gap: var(--space-2); }
  .metric-list li { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-3); font-size: var(--text-label); }
  .model-info { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); min-inline-size: 0; }
  .swatch { inline-size: 8px; block-size: 8px; border-radius: 2px; flex: none; }
  .model-name { font-weight: 600; color: var(--ink); }
  .model-nums { display: inline-flex; align-items: baseline; gap: var(--space-2); white-space: nowrap; }

  .friction-list li {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: 7px var(--space-4);
    border-block-start: 1px solid var(--line);
    font-size: var(--text-body);
  }
  .friction-list li:first-child { border-block-start: 0; }
  .friction-list a { color: var(--ink); text-decoration: none; }
  .friction-list a:hover { color: var(--link); text-decoration: underline; }

  .onboarding { display: grid; }
  .steps { margin: 0; padding: 0; list-style: none; }
  .steps li {
    display: grid;
    grid-template-columns: 24px minmax(0, 1fr) auto;
    align-items: center;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-block-start: 1px solid var(--line);
  }
  .steps li:first-child { border-block-start: 0; }
  .steps p { margin: 2px 0 0; font-size: var(--text-label); }
  .step-mark {
    display: grid;
    place-items: center;
    inline-size: 22px;
    block-size: 22px;
    border-radius: 99px;
    border: 1px solid var(--stroke);
    font-size: var(--text-label);
    font-weight: 700;
    color: var(--muted);
  }
  .steps li.done .step-mark { border-color: var(--green-mark); background: var(--green-fill); color: var(--green-ink); }

  @media (max-width: 1279.98px) {
    .summary-strip { grid-template-columns: repeat(3, minmax(0, 1fr)); }
    .metric:nth-child(4) { border-inline-start: 0; }
    .metric:nth-child(n + 4) { border-block-start: 1px solid var(--line); }
    .columns { grid-template-columns: minmax(0, 1fr); }
    .side-col { grid-template-columns: repeat(auto-fit, minmax(min(100%, 280px), 1fr)); }
  }
  @media (max-width: 767.98px) {
    .summary-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .metric:nth-child(odd) { border-inline-start: 0; }
    .metric:nth-child(n + 3) { border-block-start: 1px solid var(--line); }
    .queue-row { grid-template-columns: auto minmax(0, 1fr) auto; }
    .detail, .age { grid-column: 2; }
  }
</style>
