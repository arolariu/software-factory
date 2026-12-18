<script lang="ts">
  import { tick } from 'svelte';
  import ActivitySearch from './ActivitySearch.svelte';
  import ErrorBoundary from '../../../shell/ui/ErrorBoundary.svelte';
  import type { RunActivityDto, RunActivityEventDto } from '../../../../shared/slices/runs/schemas.js';
  import { trackAction } from '../../../shell/telemetry/actions.js';
  import {
    openRunActivityStream,
    readRunActivity,
    type ActivityConnectionState,
  } from '../activity-client.js';
  import {
    activityDefaults,
    buildActivityTimeline,
    resolveActivityBadge,
    sortActivityEventsChronologically,
    type ActivityFilters,
    type ActivityLevelName,
  } from '../activity-model.js';
  import {
    EMPTY_ACTIVITY_LEVEL_COUNTS,
    MAX_CLIENT_ACTIVITY_EVENTS,
    MIRRORED_ACTIVITY_POLL_INTERVAL_MS,
    TERMINAL_RUN_STATE_SET,
  } from '../constants.js';
  import type { RunDetail } from '../control-room-client.js';
  import ActivityEventTree from './ActivityEventTree.svelte';
  import ActivityFilterBar from './ActivityFilterBar.svelte';

  type ActivityEvent = RunActivityEventDto;
  type LevelCounts = RunActivityDto['levelCounts'];

  let {
    runId,
    runState,
    workMode,
    mirrored = false,
    pieces,
    sessions,
    selectedSessionId = null,
    minLevel = $bindable('info'),
    selectedCategories = $bindable([]),
    pieceFilter = $bindable(null),
    viewMode = $bindable('timeline'),
    collapsed = $bindable(false),
    onSelectSession,
    maxEvents = MAX_CLIENT_ACTIVITY_EVENTS,
  }: Partial<ActivityFilters> & {
    runId: string;
    runState: string;
    workMode: string;
    mirrored?: boolean;
    pieces: RunDetail['pieces'];
    sessions: RunDetail['sessions'];
    selectedSessionId?: string | null;
    onSelectSession?: (id: string | null) => void;
    maxEvents?: number;
  } = $props();

  let events = $state<ActivityEvent[]>([]);
  let levelCounts = $state<LevelCounts>({ ...EMPTY_ACTIVITY_LEVEL_COUNTS });
  const uid = $props.id();
  let localSessionFilter = $state<string | null>(null);

  let loading = $state(false);
  let loadingEarlier = $state(false);
  let loadError = $state('');
  let earlierError = $state('');
  let streamError = $state('');
  let hasEarlier = $state(false);
  let trimmedCount = $state(0);
  let browsingHistory = $state(false);
  let reloadNonce = $state(0);
  const countedLiveSeqs = new Set<number>();
  let countsWatermarkSeq = 0;

  let isLiveRun = $state(false);
  let finalized = $state(false);
  let serverMirrored = $state(false);
  let streamState = $state<ActivityConnectionState>('closed');

  let autoScroll = $state(true);
  let search = $state('');
  let unreadCount = $state(0);
  let lastLiveSeq = 0;
  let logEl = $state<HTMLDivElement | null>(null);
  let loadGeneration = 0;
  let earlierController: AbortController | null = null;

  const activeSessionFilter = $derived(selectedSessionId ?? localSessionFilter);
  const isTerminalRun = $derived(TERMINAL_RUN_STATE_SET.has(runState));
  const isMirrored = $derived(mirrored || serverMirrored);
  const query = $derived(search.trim().toLowerCase());
  const matches = (event: ActivityEvent) => !query || event.title.toLowerCase().includes(query) ||
    Object.keys(event.payload).some((key) => key.toLowerCase().includes(query));
  const filtered = $derived(query ? events.filter(matches) : events);
  const timelineRoots = $derived(buildActivityTimeline(filtered));
  const chronologicalEvents = $derived(sortActivityEventsChronologically(filtered));

  const totalCount = $derived(
    levelCounts.error + levelCounts.warn + levelCounts.info + levelCounts.debug + levelCounts.trace,
  );
  const hasActiveFilters = $derived(
    minLevel !== 'info' || selectedCategories.length > 0 || activeSessionFilter !== null || pieceFilter !== null,
  );

  const badge = $derived(
    resolveActivityBadge({ finalized, isMirrored, streamState, isTerminalRun }),
  );

  function selectSession(value: string): void {
    const next = value === '' ? null : value;
    localSessionFilter = next;
    onSelectSession?.(next);
  }

  function resetFilters(): void {
    search = '';
    ({ minLevel, selectedCategories, pieceFilter } = activityDefaults());
    selectSession('');
  }

  function incrementLevelCount(seq: number, level: ActivityLevelName): void {
    if (seq <= countsWatermarkSeq || countedLiveSeqs.has(seq)) return;
    countedLiveSeqs.add(seq);
    levelCounts = { ...levelCounts, [level]: levelCounts[level] + 1 };
  }

  function appendEvent(incoming: ActivityEvent): void {
    incrementLevelCount(incoming.seq, incoming.level);
    if (incoming.seq > lastLiveSeq && (browsingHistory || !autoScroll) && matches(incoming)) unreadCount++;
    lastLiveSeq = Math.max(lastLiveSeq, incoming.seq);
    if (browsingHistory) return;
    if (events.some((e) => e.seq === incoming.seq)) return;
    const next = [...events, incoming];
    if (next.length > maxEvents) {
      const overflow = next.length - maxEvents;
      trimmedCount += overflow;
      events = next.slice(overflow);
      hasEarlier = true;
    } else {
      events = next;
    }
    if (autoScroll) {
      void tick().then(scrollToBottom);
    }
  }

  function scrollToBottom(): void {
    if (!logEl) return;
    logEl.scrollTop = logEl.scrollHeight;
  }

  function handleScroll(): void {
    if (!logEl) return;
    const distance = logEl.scrollHeight - logEl.scrollTop - logEl.clientHeight;
    autoScroll = distance <= 32;
    if (autoScroll && !browsingHistory) unreadCount = 0;
  }

  function jumpToLatest(): void {
    unreadCount = 0;
    autoScroll = true;
    if (browsingHistory) {
      browsingHistory = false;
      reloadNonce += 1;
      return;
    }
    scrollToBottom();
  }

  function retryLoad(): void {
    reloadNonce += 1;
  }

  async function loadEarlier(): Promise<void> {
    const oldest = events[0]?.seq;
    if (loadingEarlier || !hasEarlier || oldest === undefined) return;
    const gen = loadGeneration;
    earlierController?.abort();
    const ac = new AbortController();
    earlierController = ac;
    loadingEarlier = true;
    earlierError = '';
    try {
      const page = await trackAction(
        'ui.action.activity.load_earlier',
        { 'ui.component': 'RunActivityTab', 'run.id': runId },
        () =>
          readRunActivity(
            runId,
            {
              minLevel,
              categories: selectedCategories.length > 0 ? selectedCategories : undefined,
              sessionId: activeSessionFilter,
              pieceId: pieceFilter,
              beforeSeq: oldest,
              limit: Math.min(200, maxEvents),
            },
            ac.signal,
          ),
      );
      if (gen !== loadGeneration || ac.signal.aborted) return;
      const existing = new Set(events.map((e) => e.seq));
      const fresh = page.events.filter((e) => !existing.has(e.seq));
      if (fresh.length > 0) {
        const combined = [...fresh, ...events];
        if (combined.length > maxEvents) {
          events = combined.slice(0, maxEvents);
          browsingHistory = true;
          autoScroll = false;
        } else {
          events = combined;
        }
        hasEarlier = Boolean(page.hasEarlier);
      } else {
        hasEarlier = false;
      }
    } catch {
      if (gen !== loadGeneration || ac.signal.aborted) return;
      earlierError = 'Could not load earlier activity.';
    } finally {
      if (earlierController === ac) {
        earlierController = null;
        loadingEarlier = false;
      }
    }
  }

  $effect(() => {
    const targetRunId = runId;
    const activeLevel = minLevel;
    const activeCats = [...selectedCategories];
    const activeSession = activeSessionFilter;
    const activePiece = pieceFilter;
    void workMode;
    void reloadNonce;

    loadGeneration += 1;
    earlierController?.abort();
    earlierController = null;
    loadingEarlier = false;
    browsingHistory = false;

    const ac = new AbortController();
    let streamHandle: { close(): void } | null = null;
    loading = true;
    loadError = '';
    earlierError = '';
    events = [];
    unreadCount = 0;
    trimmedCount = 0;
    hasEarlier = false;

    const categoriesArg = activeCats.length > 0 ? activeCats : undefined;

    void (async () => {
      try {
        const snapshot = await readRunActivity(
          targetRunId,
          {
            minLevel: activeLevel,
            categories: categoriesArg,
            sessionId: activeSession,
            pieceId: activePiece,
            tail: true,
            limit: Math.min(200, maxEvents),
          },
          ac.signal,
        );
        if (ac.signal.aborted) return;

        let collected = snapshot.events;
        let omitted = 0;
        if (collected.length > maxEvents) {
          omitted = collected.length - maxEvents;
          collected = collected.slice(omitted);
        }

        events = collected;
        countedLiveSeqs.clear();
        countsWatermarkSeq = snapshot.nextSeq ?? 0;
        lastLiveSeq = countsWatermarkSeq;
        for (const ev of collected) countedLiveSeqs.add(ev.seq);
        levelCounts = { ...snapshot.levelCounts };
        streamError = '';
        trimmedCount = omitted;
        hasEarlier = Boolean(snapshot.hasEarlier) || omitted > 0;
        isLiveRun = snapshot.live;
        finalized = snapshot.finalized;
        serverMirrored = snapshot.mirrored;
        loading = false;

        if (autoScroll) {
          await tick();
          if (ac.signal.aborted) return;
          scrollToBottom();
        }
        if (ac.signal.aborted) return;

        if (!snapshot.finalized) {
          streamHandle = openRunActivityStream(targetRunId, {
            minLevel: activeLevel,
            categories: categoriesArg,
            sessionId: activeSession,
            pieceId: activePiece,
            afterSeq: snapshot.nextSeq ?? 0,
            pollIntervalMs: snapshot.mirrored ? MIRRORED_ACTIVITY_POLL_INTERVAL_MS : undefined,
            onEvent: appendEvent,
            onLevelCount: ({ seq, level }) => {
              incrementLevelCount(seq, level);
            },
            onLevelCounts: (counts, watermarkSeq) => {
              if (watermarkSeq !== undefined && watermarkSeq > countsWatermarkSeq) {
                countsWatermarkSeq = watermarkSeq;
              }
              levelCounts = { ...counts };
            },
            onDone: () => {
              finalized = true;
              isLiveRun = false;
            },
            onError: () => {
              isLiveRun = false;
              streamError = 'Live activity updates stopped because access expired or this run is no longer available.';
            },
            onStateChange: (next) => {
              streamState = next;
            },
          });
        } else {
          streamState = 'closed';
        }
      } catch {
        if (ac.signal.aborted) return;
        loading = false;
        loadError = 'Could not load run activity.';
      }
    })();

    return () => {
      loadGeneration += 1;
      ac.abort();
      earlierController?.abort();
      earlierController = null;
      loadingEarlier = false;
      streamHandle?.close();
    };
  });
</script>

<section class="sheet activity-panel" class:collapsed aria-label="Run activity">
  <ActivityFilterBar
    id={`${uid}-filters`}
    badgeText={badge.text}
    badgeTone={badge.tone}
    {hasActiveFilters}
    bind:collapsed
    bind:viewMode
    {levelCounts}
    {sessions}
    {pieces}
    {activeSessionFilter}
    bind:minLevel
    bind:selectedCategories
    bind:pieceFilter
    onSelectSession={selectSession}
    onResetFilters={resetFilters}
  />

  {#if loadError}
    <div class="state-panel error-panel" role="alert">
      <p class="muted">{loadError}</p>
      <button type="button" class="retry-btn" onclick={retryLoad}>Retry</button>
    </div>
  {:else}
    <div class="activity-body-wrap">
      <ActivitySearch bind:search events={chronologicalEvents} loaded={events.length} onSearch={() => { unreadCount = 0; }} />
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="activity-log"
        class:raw-mode={viewMode === 'raw'}
        role="log"
        aria-live="off"
        aria-label="Run activity stream"
        tabindex="0"
        bind:this={logEl}
        onscroll={handleScroll}
      >
        {#if hasEarlier && !loading && events.length > 0}
          <div class="load-earlier-bar">
            <button
              type="button"
              class="load-earlier"
              disabled={loadingEarlier}
              onclick={() => { void loadEarlier(); }}
            >
              {loadingEarlier ? 'Loading earlier…' : 'Load earlier'}
            </button>
            {#if earlierError}
              <div class="earlier-error" role="alert">
                <span class="muted">{earlierError}</span>
                <button
                  type="button"
                  class="retry-btn"
                  disabled={loadingEarlier}
                  onclick={() => { void loadEarlier(); }}
                >
                  Retry
                </button>
              </div>
            {/if}
          </div>
        {/if}

        {#if trimmedCount > 0}
          <p class="trimmed-note">{`Earlier events trimmed (${trimmedCount} omitted from view).`}</p>
        {/if}

        {#if streamError}
          <div class="earlier-error" role="alert">
            <span class="muted">{streamError}</span>
            <button type="button" class="retry-btn" onclick={retryLoad}>Retry</button>
          </div>
        {/if}

        {#if loading}
          <div class="empty-state" aria-busy="true">
            <p class="muted">Loading run activity…</p>
          </div>
        {:else if filtered.length === 0}
          <div class="empty-state">
            {#if query}
              <p class="muted">No loaded events match your search.</p>
            {:else if hasActiveFilters || totalCount > 0}
              <p class="muted">No activity events match the active filters.</p>
            {:else if isLiveRun && !isTerminalRun}
              <p class="muted">Waiting for run activity…</p>
            {:else}
              <p class="muted">No activity has been recorded for this run yet.</p>
            {/if}
          </div>
        {:else}
          <ErrorBoundary label="Activity">
            <ActivityEventTree {query} {viewMode} {timelineRoots} {chronologicalEvents} {sessions} {activeSessionFilter} />
          </ErrorBoundary>
        {/if}
      </div>

      {#if (!autoScroll || browsingHistory) && events.length > 0}
        <button type="button" class="jump-latest" onclick={jumpToLatest}>
          {unreadCount ? `↓ ${unreadCount} new ${unreadCount === 1 ? 'event' : 'events'} · ` : ''}Jump to latest
        </button>
      {/if}
    </div>
  {/if}
</section>

<style>
  .activity-panel {
    display: grid;
    grid-template-columns: 230px minmax(0, 1fr);
    grid-template-rows: auto 1fr;
    gap: 0;
    overflow: hidden;
  }
  .activity-panel.collapsed { grid-template-columns: minmax(0, 1fr); }
  @media (max-width: 970px) {
    .activity-panel { grid-template-columns: minmax(0, 1fr); }
  }
  .error-panel {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-4);
  }
  .load-earlier-bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .earlier-error {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-label);
  }
  .activity-body-wrap { position: relative; min-inline-size: 0; }
  .activity-log {
    max-block-size: 560px;
    min-block-size: 260px;
    overflow-y: auto;
    padding: var(--space-3) var(--space-4);
    background: var(--surface);
    color: var(--ink);
    display: grid;
    align-content: start;
    gap: var(--space-2);
  }
  .activity-log.raw-mode {
    background: var(--log-bg);
    color: #e6edf3;
    font-family: var(--mono);
  }
  .raw-mode .muted, .raw-mode .trimmed-note { color: var(--log-muted); }
  .activity-log:focus-visible { outline: 2px solid var(--link); outline-offset: -2px; }
  .raw-mode:focus-visible,
  .raw-mode button:focus-visible,
  .raw-mode + .jump-latest:focus-visible { outline-color: var(--log-focus); }
  .empty-state { padding: var(--space-4) 0; }
  .empty-state p, .trimmed-note { margin: 0; }
  .trimmed-note {
    font-size: var(--text-label);
    color: var(--muted);
    border-block-end: 1px dashed var(--line);
    padding-block-end: var(--space-1);
  }
  .load-earlier {
    min-height: var(--target);
    padding: 2px 8px;
    font-size: var(--text-label);
    background: var(--surface);
    color: var(--link);
  }
  .raw-mode .load-earlier {
    background: #21262d;
    color: #79c0ff;
  }
  .raw-mode .load-earlier:hover:not(:disabled) { border-color: currentColor; }
  .jump-latest {
    position: absolute;
    inset-block-end: 12px;
    inset-inline-end: 16px;
    padding: 5px 12px;
    border-radius: 99px;
    border: 1px solid var(--action);
    background: var(--action);
    color: var(--surface);
    font-size: var(--text-label);
    font-weight: 600;
  }
</style>
