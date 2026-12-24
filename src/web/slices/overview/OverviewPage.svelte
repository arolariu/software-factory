<script module lang="ts">
  import type { ControlRoomRunDto, RunDetailDto, RunsOverviewDto, RunStageDto } from '../../../shared/slices/runs/schemas.js';
  import type { AnalyticsTimeRange } from '../../../shared/core/time-windows.js';
  import { defineQueue } from '../../shell/context.js';
  import CrossScopeNotice, { type ElsewhereBookmark } from '../../shell/ui/CrossScopeNotice.svelte';

  const useOverview = defineQueue<{ range: AnalyticsTimeRange; selectedStage: RunStageDto | null; elsewhere: ElsewhereBookmark }>();
</script>

<script lang="ts">
  import When from '../../shell/ui/When.svelte';
  import {
    activeStages, conflictStageLabel, formatCreditsCompact, isMirroredRun, mirroredDeviceLabel, pendingFamily, pullStatusChip, type readOverview, runProgressRank, scopeOverview,
    stageLabel, stageOccupancy, timeRangeLabel, timeRanges,
  } from '../runs/control-room-client.js';
  import { createPageLoader } from '../runs/page-loader.svelte.js';
  import { readRun } from '../runs/api.js';
  import { workModeText } from '../runs/labels.js';
  import { listKeys } from '../../shell/ui/keys.js';
  import PiecesBar from '../runs/components/PiecesBar.svelte';
  import Coverage from '../../shell/ui/Coverage.svelte';
  import { useShell } from '../../shell/context.js';
  import { plural, scopeContextLabel } from '../../shell/queue/scope-sync.js';
  import { narrowed } from '../../shell/routing/routes.js';
  import { icons } from '../../shell/ui/icons.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import ShareRing from '../../shell/ui/ShareRing.svelte';
  import SignedOutPanel from '../../shell/layout/SignedOutPanel.svelte';
  import { runStatus } from '../../shell/ui/status-families.js';
  import StatusChip from '../../shell/ui/StatusChip.svelte';
  import {
    DEFAULT_OVERVIEW_RANGE,
    MAX_VISIBLE_IN_FLIGHT_RUNS,
    OVERVIEW_LOADING_SLOTS,
    OVERVIEW_MODEL_COLORS,
    OVERVIEW_POLL_MS,
  } from './constants.js';
  import CreditsChart from './CreditsChart.svelte';
  import OnboardingChecklist from './OnboardingChecklist.svelte';
  import TriageStepperBar from '../runs/components/TriageStepperBar.svelte';
  import { createBufferedData } from '../runs/stable-snapshot.svelte.js';
  import { tooltip } from '../../shell/ui/tooltip.svelte.js';
  import { creditText } from '../../shell/ui/units.js';

  const {
    read,
    connectionsCount = null,
    copilotCount = null,
  }: {
    read: typeof readOverview;
    connectionsCount?: number | null;
    copilotCount?: number | null;
  } = $props();

  const shell = useShell();
  const uid = $props.id();
  const pct = new Intl.NumberFormat('en-US', { maximumFractionDigits: 0 });
  const colorAt = (index: number) => OVERVIEW_MODEL_COLORS[Math.min(index, OVERVIEW_MODEL_COLORS.length - 1)]!;

  const { saved, remember } = useOverview(() => ({ range, selectedStage, elsewhere }));
  let elsewhere = $state.raw(saved?.elsewhere ?? null);
  let range = $state<AnalyticsTimeRange>(saved?.range ?? DEFAULT_OVERVIEW_RANGE);
  let selectedStage = $state<RunStageDto | null>(saved?.selectedStage ?? null);
  const loader = createPageLoader<RunsOverviewDto>(
    { key: 'factory:overview', source: () => {
      const request = read;
      return async (signal) => ({ data: await request(range, shell.scope)(signal) });
    } },
    'Overview data could not be loaded. Try again.',
    { watchScope: true, pollMs: OVERVIEW_POLL_MS },
  );

  const buffered = createBufferedData(() => loader.data);
  const projection = $derived(buffered.current && scopeOverview(buffered.current, shell.scope));
  const decisions = $derived(projection?.queue.filter(({ item }) => item.kind === 'decision').map(({ item, run }) => ({
    runId: run.runId, workItemKey: run.workItemKey, repoName: run.repoName, decisionLabel: item.label,
    href: `/runs/${encodeURIComponent(run.runId)}#pending-${encodeURIComponent(item.id)}`,
  })) ?? []);
  const next = $derived(projection?.queue[0]);
  const planRun = $derived(next?.item.type === 'plan_approval' ? next.run.runId : null);
  const revision = $derived(next?.run.planRevisions);
  let plan = $state.raw<RunDetailDto['plan'] | undefined>();
  $effect(() => {
    plan = undefined;
    const version = revision;
    if (!planRun) return;
    const controller = new AbortController();
    void readRun(planRun, controller.signal).then((detail) => {
      if (!controller.signal.aborted) {
        plan = detail.run?.runId === planRun && detail.plan?.revision === version && !detail.plan?.decision ? detail.plan : null;
      }
    }, () => { if (!controller.signal.aborted) plan = null; });
    return () => controller.abort();
  });

  const context = $derived.by(() => {
    const uncheckedCount = loader.data ? loader.data.unchecked.length : 0;
    const checkedCount = loader.data ? loader.data.repositories.length : 0;
    const scopeText = scopeContextLabel(shell.scope, shell.scopeName, checkedCount, checkedCount + uncheckedCount);
    return `${scopeText} · your runs only`;
  });

  function settledConflict(run: ControlRoomRunDto): string | null {
    const outcome = run.conflictStage?.outcome;
    return outcome === 'skipped' || outcome === 'resolved' ? conflictStageLabel(run.conflictStage) : null;
  }

  function runChip(run: ControlRoomRunDto) {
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
    range = (event.currentTarget as HTMLSelectElement).value as AnalyticsTimeRange;
    void loader.load().then(buffered.flush);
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
      {#if buffered.hasBufferedUpdate}<button type="button" onclick={buffered.flush}>Apply updates</button>{/if}
      <a class="control-link" href="/issues?new=1">New work item</a>
      <a class="primary" href="/runs">Open runs</a>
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
  {:else if !buffered.current}
    <div class="sheet summary-strip" aria-busy="true" aria-label="Loading overview metrics">
      {#each OVERVIEW_LOADING_SLOTS as slot (slot)}
        <div class="metric">
          <span class="metric-label muted">Loading…</span>
          <span class="metric-value muted">—</span>
        </div>
      {/each}
    </div>
  {:else}
    {@const overview = buffered.current}
    {@const scoped = projection!}
    {@const unchecked = overview.unchecked}
    {@const checkedCount = overview.repositories.length}
    {@const partial = unchecked.length > 0}
    {@const unknown = partial && (shell.scope ? !overview.repositories.some((repo) => repo.id === shell.scope) : checkedCount === 0)}
    {@const empty = unknown ? 'Unknown until access is checked.' : partial ? 'None in checked repositories.' : null}
    {@const s = scoped.summary}
    {@const outcomes = [
      { name: 'Merged', n: s.prsMerged, color: 'var(--green-mark)' },
      { name: 'Closed unmerged', n: s.prsClosedUnmerged, color: 'var(--slate-mark)' },
    ]}
    {@const counts = stageOccupancy(scoped.inFlight)}
    {@const matching = scoped.inFlight
      .filter((run) => selectedStage === null || run.stage === selectedStage)
      .toSorted((left, right) => runProgressRank(right) - runProgressRank(left) || right.updatedAt.localeCompare(left.updatedAt))}
    {@const visibleInFlight = matching.slice(0, MAX_VISIBLE_IN_FLIGHT_RUNS)}
    {@const totalModelCredits = overview.summary.models.reduce((sum, item) => sum + (item.credits ?? 0), 0)}
    {@const showOnboarding = (connectionsCount === 0 && overview.runs.length === 0) || copilotCount === 0}
    {#if loader.errorText}
      <p class="notice" role="alert">{loader.errorText} <button type="button" class="quiet-action" onclick={() => void loader.load()}>Retry</button></p>
    {/if}

    <Coverage {unchecked} checked={checkedCount} onChecked={() => void loader.load()} />

    {#if showOnboarding}
      <OnboardingChecklist reposReady={(connectionsCount ?? 0) > 0} copilotReady={(copilotCount ?? 0) > 0} started={overview.runs.length > 0} />
    {/if}

    <section class="sheet summary-strip" aria-label="Factory summary" data-numeric>
      <div class="metric-group">Right now{partial && !unknown ? ' · checked repositories' : ''}</div>
      {#if unknown}
        <p class="unknown">{empty}</p>
      {:else}
      <div class="metric">
        <span class="metric-label">Runs in flight</span>
        <span class="metric-value">{s.runsInFlight}</span>
        <span class="metric-sub muted">{partial && !s.runsInFlight ? empty : plural(s.activeSessions, 'session working', 'sessions working')}</span>
      </div>

      <div class="metric">
        <span class="metric-label">Runs needing you</span>
        <span class="metric-value" class:decision-ink={s.needsYouHasDecision && s.needsYouRuns > 0}>
          {unchecked.length > 0 && s.needsYouRuns > 0 ? `≥ ${s.needsYouRuns}` : s.needsYouRuns}
        </span>
        <span class="metric-sub muted">
          {#if scoped.queue.length}
            {plural(scoped.queue.length, 'request', 'requests')}{#if s.oldestWaitAt} · oldest <When at={s.oldestWaitAt} />{/if}
          {:else}{empty ?? 'nothing waiting'}{/if}
        </span>
      </div>
      {/if}

      <div class="metric-group period">{timeRangeLabel(range)}{partial && !unknown ? ' · checked repositories' : ''}</div>
      {#if unknown}
        <p class="unknown period">{empty}</p>
      {:else}
      <div class="metric">
        <span class="metric-label">PRs opened</span>
        <span class="metric-value">{s.prsOpened}</span>
      </div>

      <div class="metric">
        <span class="metric-label">PRs merged</span>
        <span class="metric-value">{s.prsMerged}</span>
        <span class="metric-sub muted">{`${s.prsClosedUnmerged} closed unmerged`}</span>
      </div>

      <div class="metric">
        <span class="metric-label">Credits</span>
        <span class="metric-value" {@attach tooltip(s.credits.measured === null ? 'Not yet measured' : undefined)}>
          {formatCreditsCompact(s.credits)}
        </span>
        <span class="metric-sub muted">
          {s.credits.unmeasuredSessions > 0 ? `${s.credits.unmeasuredSessions} not reporting` : s.credits.measured === null ? 'not measured yet' : 'all sessions reported'}
        </span>
      </div>

      <div class="metric">
        <span class="metric-label">Credits / merged PR</span>
        <span class="metric-value" {@attach tooltip(s.medianCreditsPerMergedPr.value === null ? 'Not yet measured' : undefined)}>
          {creditText(s.medianCreditsPerMergedPr.value, 0)}
        </span>
        <span class="metric-sub muted">
          {s.medianCreditsPerMergedPr.sampleSize > 0 ? `median · n = ${s.medianCreditsPerMergedPr.sampleSize}` : 'not measured yet'}
        </span>
      </div>
      {/if}
    </section>

    {#if scoped.otherNeedsYouRuns > 0}
      {@const attention = loader.currentAccess && loader.data ? shell.pulse?.otherScopeNeedsYou(shell.scope, loader.data) : undefined}
      <CrossScopeNotice {...attention} more count={scoped.otherNeedsYouRuns} hasDecision={scoped.otherNeedsYouHasDecision}
        {remember} bind:bookmark={elsewhere} onShowAll={() => shell.setScope(null)} />
    {/if}
    <div class="columns" {@attach buffered.track}>
      <section class="sheet decision-pane" aria-labelledby={`${uid}-decision`}>
        <div class="section-head">
          <h2 id={`${uid}-decision`}>
            {#if next?.item.kind === 'decision'}<span class="decision-mark" aria-hidden="true"></span>{/if}
            {next?.item.kind === 'action' ? 'Next action' : 'Next decision'}
          </h2>
          {#if next}<span class="age muted">Waiting <When at={next.item.since} /></span>{/if}
          <TriageStepperBar queue={decisions} currentRunId={next?.run.runId} />
        </div>
        {#if next}
          {@const run = next.run}
          <div class="queue-row evidence">
            <div class="queue-chips">
              <a href={run.issueUrl} target="_blank" rel="noreferrer">{run.repoName} #{run.workItemKey}</a>
              <StatusChip status={{ family: pendingFamily(next.item.kind), label: next.item.label }} />
              {#if isMirroredRun(run.ownership, run.state)}<span class="chip mirrored-badge">{mirroredDeviceLabel(run.ownership)}</span>{/if}
            </div>
            <h3>{run.title}</h3>
            <div class="facts muted">
              <span>{next.item.detail}</span>
              <span class="chip">{workModeText(run.workMode)}</span>
              <span>{run.usage.measured === null ? 'Not yet measured' : `${formatCreditsCompact(run.usage)} credits`}</span>
              {#if run.pull}<span>PR #{run.pull.number} · {pullStatusChip(run.pull.status)}</span>{/if}
            </div>
            <!-- svelte-ignore a11y_no_noninteractive_tabindex (bounded plan and piece evidence scrolls independently) -->
            <div class="revision" role="region" aria-label="Decision evidence" tabindex="0">
              {#if planRun}
                {#if plan}
                  <h4>Plan summary · v{plan.revision}</h4>
                  <p>{plan.summary}</p>
                  <ol>
                    {#each plan.pieces as piece (piece.id)}
                      <li><strong>{piece.title}</strong><p class="muted">{piece.scope}</p></li>
                    {/each}
                  </ol>
                {:else}
                  <p class="muted">{plan === undefined ? 'Loading the plan…' : 'Revision unavailable. Open the run to check the latest plan.'}</p>
                {/if}
              {:else}
                {#if run.attention?.note}<p>{run.attention.note}</p>{/if}
                {#if run.pieces.length}
                  <h4>Piece progress</h4>
                  <ol>
                    {#each run.pieces as piece (piece.id)}
                      <li><strong>{piece.title}</strong><p class="muted">{piece.state.replaceAll('_', ' ')} · {piece.checks ?? 'No check results'}</p></li>
                    {/each}
                  </ol>
                {/if}
              {/if}
            </div>
            <div class="actions">
              <a class={next.item.kind === 'decision' ? 'primary' : 'control-link'} use:remember={'next'} href={next.href}
                target={next.external ? '_blank' : undefined} rel="noreferrer">{next.item.actionLabel}</a>
              <a class="control-link" use:remember={'decision'} href={`/runs/${encodeURIComponent(run.runId)}`}>Open run</a>
              {#if run.pull}<a class="control-link" href={run.pull.url} target="_blank" rel="noreferrer">
                <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24"><path d={icons['pull-requests']} /></svg>View PR
              </a>{/if}
            </div>
          </div>
        {:else}
          <div class="calm-empty">
            <h3>{empty ?? 'Nothing needs you right now.'}</h3>
            <p class="muted">{unchecked.length ? 'Check access to include unavailable repositories.' : 'No outstanding requests in this scope.'}</p>
            <a class="control-link" href="/issues">Browse issues</a>
          </div>
        {/if}
      </section>
      <div class="primary-col">
        <section class="sheet queue-card" aria-labelledby={`${uid}-needs`}>
          <div class="section-head">
            <div class="head-title">
              <h2 id={`${uid}-needs`}>Also needs you</h2>
              {#if scoped.queue.length > 1}
                <span class="count-badge" data-decision={String(scoped.queue[1]?.item.kind === 'decision')} data-numeric>{scoped.queue.length - 1}</span>
              {/if}
            </div>
            <a class="more" href="/runs?needs=1">Open queue →</a>
          </div>
          {#if scoped.queue.length < 2}
            <p class="calm-empty muted">{empty ?? 'No other requests in this scope.'}</p>
          {:else}
            <ul class="queue-list compact-list" use:listKeys>
              {#each scoped.queue.slice(1) as entry (`${entry.run.runId}:${entry.item.id}`)}
                <li class="queue-row">
                  <span class="queue-chips">
                    <span class="chip">{workModeText(entry.run.workMode)}</span>
                    <span class="muted">{entry.run.repoName}</span>
                    <StatusChip status={{ family: pendingFamily(entry.item.kind), label: entry.item.label }} />
                    <span class="muted">{entry.item.detail}</span>
                    {#if isMirroredRun(entry.run.ownership, entry.run.state)}
                      <span class="chip mirrored-badge">{mirroredDeviceLabel(entry.run.ownership)}</span>
                    {/if}
                  </span>
                  <a class="run-title" data-row-primary use:remember={entry.item.id} href={`/runs/${encodeURIComponent(entry.run.runId)}`}>
                    <span class="issue-key" data-numeric>{`#${entry.run.workItemKey}`}</span>
                    <span>{entry.run.title}</span>
                  </a>
                  <span class="age muted"><When at={entry.item.since} /></span>
                  {#if entry.external}
                    <a class="control-link action-btn" href={entry.href} target="_blank" rel="noreferrer">
                      <span>{entry.item.actionLabel}</span>
                      <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
                    </a>
                  {:else}
                    <a class="control-link action-btn" use:remember={'action'} href={entry.href}>{entry.item.actionLabel}</a>
                  {/if}
                </li>
              {/each}
            </ul>
          {/if}
        </section>

        <section class="sheet runs-card" aria-labelledby={`${uid}-runs`}>
          <div class="section-head">
            <div class="head-title">
              <h2 id={`${uid}-runs`}>In progress</h2>
              <span class="muted count-plain" data-numeric>
                {unknown ? '—' : visibleInFlight.length}{matching.length > visibleInFlight.length ? ` of ${matching.length}` : ''}{selectedStage ? ` · ${stageLabel(selectedStage)}` : ''}
              </span>
            </div>
            <a class="more" href={selectedStage ? `/runs?stage=${selectedStage}` : '/runs'}>All runs →</a>
          </div>
          {#if visibleInFlight.length === 0}
            <div class="empty-runs">
              <p class="muted">
                {empty ?? (selectedStage === null ? 'No runs in flight right now.' : `No runs in ${stageLabel(selectedStage).toLowerCase()} right now.`)}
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
                    <th scope="col">Stage</th>
                    <th scope="col">Credits</th>
                  </tr>
                </thead>
                <tbody use:listKeys>
                  {#each visibleInFlight as run (run.runId)}
                    <tr>
                      <td class="title-cell">
                        <a data-row-primary use:remember href={`/runs/${encodeURIComponent(run.runId)}`}>{run.title}</a>
                        <div class="facts muted">
                          <span class="mono-cell">{shell.scope === null ? run.repoName : ''} #{run.workItemKey}</span>
                          <span class="chip">{workModeText(run.workMode)}</span>
                          {#if run.pull}
                            <a href={run.pull.url} target="_blank" rel="noreferrer">{`#${run.pull.number}`}</a>
                            <span>{pullStatusChip(run.pull.status)}</span>
                          {/if}
                          <When at={run.updatedAt} />
                        </div>
                      </td>
                      <td>
                        <StatusChip status={runChip(run)} />
                        {#if isMirroredRun(run.ownership, run.state)}
                          <span class="chip mirrored-badge">{mirroredDeviceLabel(run.ownership)}</span>
                        {/if}
                        {#if run.pieces.length}<div><PiecesBar pieces={run.pieces} /></div>{/if}
                      </td>
                      <td {@attach tooltip(run.usage.measured === null ? 'Not yet measured' : undefined)}>{formatCreditsCompact(run.usage)}</td>
                    </tr>
                  {/each}
                </tbody>
              </table>
            </div>
          {/if}
        </section>
      </div>
    </div>
    {#if !unknown}
    <aside class="side-col" aria-label="Usage and friction insights">
        {#if partial}<p class="muted">Totals include checked repositories only.</p>{/if}
        <section class="sheet">
          <div class="section-head"><h2>Stage totals</h2><span class="muted">Now</span></div>
          <div class="pipeline-strip" role="group" aria-label="Filter runs in flight by stage">
            <button type="button" class="stage-btn" aria-pressed={selectedStage === null} onclick={() => { selectedStage = null; }}>
              All in flight <span class="stage-count" data-numeric>{scoped.inFlight.length}</span>
            </button>
            {#each activeStages as stage (stage.id)}
              <button type="button" class="stage-btn" aria-pressed={selectedStage === stage.id}
                onclick={() => { selectedStage = selectedStage === stage.id ? null : stage.id; }}>
                {stage.label} <span class="stage-count" data-numeric>{counts.get(stage.id)}</span>
              </button>
            {/each}
          </div>
        </section>
        <section class="sheet">
          <div class="section-head"><h2>Pull request outcomes</h2><span class="muted">{timeRangeLabel(range)}</span></div>
          <div class="side-body breakdown" data-numeric>
            <ShareRing label={`Closed pull requests: ${s.prsMerged} merged, ${s.prsClosedUnmerged} unmerged`} parts={outcomes} />
            <div class="metric-list">
              <strong>{s.prsMerged + s.prsClosedUnmerged} closed</strong>
              {#each outcomes as outcome (outcome.name)}
                <div class="outcome">
                  <span class="swatch" style:background={outcome.color} aria-hidden="true"></span>
                  {outcome.name} <strong>{outcome.n}</strong>
                </div>
              {/each}
            </div>
          </div>
        </section>
        <CreditsChart days={overview.summary.dailyCredits} totalUnmeasured={overview.summary.credits.unmeasuredSessions}
          title={range === '7d' ? 'Weekly usage' : `Credits · ${timeRangeLabel(range)}`} moreHref={narrowed('/insights', shell.scope)} />

        <section class="sheet side-card" aria-labelledby={`${uid}-models`}>
          <div class="section-head">
            <h2 id={`${uid}-models`}>Model mix</h2>
          </div>
          <div class="side-body" class:breakdown={totalModelCredits > 0}>
            {#if overview.summary.models.length === 0}
              <p class="muted zero-copy">{empty ?? 'No model sessions recorded in this period.'}</p>
            {:else}
              {#if totalModelCredits > 0}
                <ShareRing label="Model share of measured credits"
                  parts={overview.summary.models.map((item, index) => ({ name: item.model, n: item.credits ?? 0, color: colorAt(index) }))} />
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
                      <strong>{formatCreditsCompact({ measured: item.credits, unmeasuredSessions: item.unmeasuredSessions })}</strong>
                    </span>
                  </li>
                {/each}
              </ul>
            {/if}
          </div>
        </section>

        <section class="sheet friction" aria-labelledby={`${uid}-friction`}>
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
    {/if}
  {/if}
</div>

<style>
  .overview-page { display: grid; grid-template-columns: minmax(0, 1fr); container-type: inline-size; gap: var(--space-3); overflow-wrap: anywhere; }
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .summary-strip {
    display: grid;
    grid-template-columns: 1fr 1fr .95fr 1fr 1fr 1.25fr;
  }
  .metric {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: baseline;
    align-content: start;
    gap: 2px var(--space-2);
    padding: var(--space-2) var(--space-3);
    border-inline-start: 1px solid var(--line);
  }
  .metric-group, .unknown { grid-column: span 2; margin: 0; padding: var(--space-1) var(--space-3); font-size: var(--text-label); }
  .metric-group { font-weight: 600; background: var(--quiet); }
  .metric-group.period { grid-column: 3 / -1; grid-row: 1; border-inline-start: 1px solid var(--line); }
  .unknown.period { grid-column: 3 / -1; }
  .metric-group:first-child + .metric { border-inline-start: 0; }
  .metric-label { color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.35; }
  .metric-value { grid-row: 1; font-size: var(--text-section); font-weight: 700; line-height: 1.2; color: var(--ink); }
  .metric-value.decision-ink { color: var(--amber-ink); }
  .metric-sub { grid-column: 1 / -1; font-size: var(--text-label); line-height: 1.35; }
  .pipeline-strip {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-1);
    padding: var(--space-3);
  }
  .stage-btn {
    display: inline-flex;
    align-items: center;
    justify-content: space-between;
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
    grid-template-columns: minmax(0, 1fr) minmax(0, 1.12fr);
    gap: var(--space-3);
  }
  .primary-col, .side-col { display: grid; gap: var(--space-3); min-inline-size: 0; }
  .primary-col { grid-template-rows: auto 1fr; align-items: start; }
  .side-col { grid-template-columns: repeat(4, minmax(0, 1fr)); }
  .friction { grid-column: 1 / -1; }
  .friction-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 300px), 1fr)); }
  .outcome { display: grid; grid-template-columns: auto 1fr auto; align-items: center; gap: var(--space-2); }

  .decision-pane { display: flex; flex-direction: column; }
  .decision-pane .evidence {
    display: flex; flex-direction: column; align-items: stretch; gap: var(--space-3); flex: 1;
    padding: var(--space-4) var(--space-5); border: none; font-size: var(--text-roomy);
  }
  h3, h4, .evidence p { margin: 0; }
  h3 { font-size: var(--text-decision); line-height: 1.3; }
  .facts, .actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-3); }
  .facts { font-size: var(--text-label); }
  .actions { padding-top: var(--space-4); border-top: 1px solid var(--line); margin-top: auto; }
  .actions a { flex: 1 1 auto; font-size: var(--text-body); }
  .revision { max-block-size: max(160px, 32vh); overflow: auto; padding-top: var(--space-3); border-top: 1px solid var(--line); }
  .revision:focus-visible { outline-offset: -2px; }
  .revision h4 { margin-block-end: var(--space-2); }
  .revision ol { margin: var(--space-3) 0 0; padding: 0; list-style-position: inside; border: 1px solid var(--line); border-radius: var(--radius); }
  .revision li { background: var(--canvas); padding: var(--space-2) var(--space-4); font-size: var(--text-body); }
  .revision li::marker { color: var(--action); font-weight: 650; }
  .revision li + li { border-top: 1px solid var(--line); }
  .revision li p { margin-inline-start: 2ch; }

  .section-head {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-2) var(--space-4);
    min-block-size: 37px;
    font-size: var(--text-label);
    border-block-end: 1px solid var(--line);
  }
  .head-title { display: flex; align-items: center; gap: var(--space-2); min-inline-size: 0; }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .decision-mark {
    display: inline-block; inline-size: 10px; block-size: 10px; margin-inline: 2px var(--space-2);
    transform: rotate(45deg); border: 1.5px solid var(--amber-ink); background: var(--amber-fill);
  }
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

  .calm-empty { margin: 0; padding: var(--space-4); }
  .queue-list { margin: 0; padding: 0; list-style: none; max-block-size: min(224px, 27vh); overflow: auto; }
  .queue-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: center;
    gap: 1px var(--space-3);
    padding: var(--space-2) var(--space-4);
    border-block-start: 1px solid var(--line);
  }
  .queue-row:first-child { border-block-start: 0; }
  .queue-chips { display: inline-flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); font-size: var(--text-label); }
  .queue-list .queue-chips, .run-title { grid-column: 1; }
  .run-title {
    display: flex;
    align-items: baseline;
    gap: var(--space-2);
    min-inline-size: 0;
    color: var(--ink);
    font-weight: 600;
    text-decoration: none;
  }
  .run-title:hover { color: var(--link); text-decoration: underline; }
  .issue-key { flex: none; font: var(--text-label)/1.4 var(--mono); color: var(--muted); }
  .age { grid-area: 1 / 2; text-align: end; font-size: var(--text-label); }
  .action-btn { grid-area: 2 / 2; max-width: 124px; padding-inline: var(--space-3); font-size: var(--text-label); text-align: center; }
  .ext-icon { inline-size: 14px; block-size: 14px; stroke: currentColor; stroke-width: 1.75; fill: none; }

  .empty-runs { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); padding: var(--space-4); }
  .empty-runs p { margin: 0; }
  .table-wrap { overflow: auto; max-block-size: min(232px, 30vh); }
  .runs-table { inline-size: 100%; table-layout: fixed; border-collapse: collapse; text-align: left; }
  .runs-table th, .runs-table td { padding: var(--space-1) var(--space-3); border-block-start: 1px solid var(--line); vertical-align: middle; }
  .runs-table tr > :last-child { inline-size: 68px; text-align: end; }
  .runs-table th:nth-child(2) { inline-size: 28%; }
  .runs-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  .runs-table tbody tr:hover { background: var(--quiet); }
  .mono-cell { font: var(--text-label)/1.4 var(--mono); color: var(--muted); }
  .title-cell > a { display: block; color: var(--ink); font-weight: 600; text-decoration: none; }
  .title-cell a:hover { color: var(--link); text-decoration: underline; }

  .side-body { display: grid; gap: var(--space-3); padding: var(--space-4); }
  .breakdown { grid-template-columns: 28% minmax(0, 1fr); align-items: center; min-block-size: 122px; }
  .zero-copy { margin: 0; }
  .metric-list, .friction-list { margin: 0; padding: 0; list-style: none; }
  .metric-list { display: grid; gap: var(--space-2); font-size: var(--text-label); }
  .metric-list li { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-3); font-size: var(--text-label); }
  .model-info { display: flex; flex-wrap: wrap; align-items: center; gap: 1px var(--space-1); min-inline-size: 0; }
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

  @container (max-width: 1030px) {
    .side-col { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .decision-pane .evidence { padding: var(--space-4); }
    .metric { padding-inline: var(--space-2); }
    .metric-value { font-size: var(--text-body); }
  }
  @container (max-width: 740px) {
    .summary-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .metric-group.period, .unknown.period { grid-column: 1 / -1; grid-row: auto; border-inline-start: 0; }
    .metric:nth-child(4) { border-inline-start: 0; }
    .metric:nth-child(n + 4) { border-block-start: 1px solid var(--line); }
    .columns { grid-template-columns: minmax(0, 1fr); }
    .queue-list, .revision, .table-wrap { max-block-size: none; }
  }
  @container (max-width: 540px) {
    .side-col { grid-template-columns: minmax(0, 1fr); }
    .summary-strip { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .metric:nth-child(odd) { border-inline-start: 0; }
    .metric:nth-child(4) { border-inline-start: 1px solid var(--line); }
    .metric:nth-child(n + 3) { border-block-start: 1px solid var(--line); }
    .queue-row { grid-template-columns: minmax(0, 1fr); }
    .queue-row .age, .action-btn { grid-area: auto; text-align: start; }
  }
</style>
