<script lang="ts">
  import { tick } from 'svelte';
  import type { ApiDto } from '../../shared/api/schemas.js';
  import When from '../shell/ui/When.svelte';
  import { trackAction } from '../shell/telemetry/actions.js';
  import {
    openRunActivityStream,
    readRunActivity,
    type ActivityConnectionState,
  } from './activity-client.js';
  import {
    buildActivityTimeline,
    activityDefaults, type ActivityFilters,
    sortActivityEventsChronologically,
    type ActivityCategory,
    type ActivityLevelName,
    type FoldedActivityNode,
  } from './activity-model.js';
  import type { RunDetail } from './control-room-client.js';
  import { formatDurationMs, passKindText } from './labels.js';

  type ActivityEvent = ApiDto<'runActivityEvent'>;
  type LevelCounts = ApiDto<'runActivity'>['levelCounts'];

  const MAX_CLIENT_EVENTS = 2_000;
  const COLLAPSE_CHARS = 800;
  const COLLAPSE_LINES = 12;
  const TERMINAL_STATES = new Set(['completed', 'stopped', 'failed', 'rejected']);

  const LEVELS: readonly { id: ActivityLevelName; label: string; tag: string }[] = [
    { id: 'error', label: 'Error', tag: 'ERR' },
    { id: 'warn', label: 'Warn', tag: 'WARN' },
    { id: 'info', label: 'Info', tag: 'INFO' },
    { id: 'debug', label: 'Debug', tag: 'DBG' },
    { id: 'trace', label: 'Trace', tag: 'TRC' },
  ];

  const LEVEL_TAGS: Readonly<Record<ActivityLevelName, string>> = {
    error: 'ERR',
    warn: 'WARN',
    info: 'INFO',
    debug: 'DBG',
    trace: 'TRC',
  };

  const CATEGORIES: readonly { id: ActivityCategory; label: string; tag: string }[] = [
    { id: 'tool', label: 'Tools', tag: 'TOOL' },
    { id: 'subagent', label: 'Sub-agents', tag: 'SUBAGENT' },
    { id: 'skill', label: 'Skills', tag: 'SKILL' },
    { id: 'message', label: 'Messages', tag: 'MESSAGE' },
    { id: 'reasoning', label: 'Reasoning', tag: 'REASONING' },
    { id: 'permission', label: 'Permissions', tag: 'PERM' },
    { id: 'hook', label: 'Hooks', tag: 'HOOK' },
    { id: 'mcp', label: 'MCP', tag: 'MCP' },
    { id: 'context', label: 'Context', tag: 'CONTEXT' },
    { id: 'usage', label: 'Usage', tag: 'USAGE' },
    { id: 'lifecycle', label: 'Lifecycle', tag: 'LIFECYCLE' },
    { id: 'error', label: 'Errors', tag: 'ERROR' },
    { id: 'other', label: 'Other', tag: 'OTHER' },
  ];

  const CATEGORY_TAGS: Readonly<Record<ActivityCategory, string>> = Object.fromEntries(
    CATEGORIES.map((c) => [c.id, c.tag]),
  ) as Readonly<Record<ActivityCategory, string>>;

  const EMPTY_COUNTS: LevelCounts = { error: 0, warn: 0, info: 0, debug: 0, trace: 0 };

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
    maxEvents = MAX_CLIENT_EVENTS,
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
  let levelCounts = $state<LevelCounts>({ ...EMPTY_COUNTS });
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

  let expandedDetails = $state<Record<string, boolean>>({});
  let collapsedNodes = $state<Record<string, boolean>>({});
  let autoScroll = $state(true);
  let logEl = $state<HTMLDivElement | null>(null);
  let loadGeneration = 0;
  let earlierController: AbortController | null = null;

  const activeSessionFilter = $derived(selectedSessionId ?? localSessionFilter);
  const isTerminalRun = $derived(TERMINAL_STATES.has(runState));
  const isMirrored = $derived(mirrored || serverMirrored);
  const sessionMap = $derived(new Map(sessions.map((s) => [s.id, s])));
  const timelineRoots = $derived(buildActivityTimeline(events));
  const chronologicalEvents = $derived(sortActivityEventsChronologically(events));

  const totalCount = $derived(
    levelCounts.error + levelCounts.warn + levelCounts.info + levelCounts.debug + levelCounts.trace,
  );
  const hasActiveFilters = $derived(
    minLevel !== 'info' || selectedCategories.length > 0 || activeSessionFilter !== null || pieceFilter !== null,
  );

  const badgeText = $derived.by(() => {
    if (finalized) return 'Complete';
    if (isMirrored) return 'Mirrored · synced snapshot';
    if (streamState === 'polling') return 'Polling fallback';
    if (isTerminalRun) return 'Finalizing…';
    if (streamState === 'live') return 'Live';
    if (streamState === 'reconnecting') return 'Reconnecting…';
    if (streamState === 'connecting') return 'Connecting…';
    return 'Waiting';
  });

  const badgeTone = $derived.by(() => {
    if (finalized) return 'muted';
    if (isMirrored) return 'info';
    if (streamState === 'polling' || isTerminalRun || streamState === 'reconnecting') return 'warn';
    if (streamState === 'live') return 'live';
    return 'muted';
  });

  function toggleCategory(cat: ActivityCategory): void {
    if (selectedCategories.includes(cat)) {
      selectedCategories = selectedCategories.filter((c) => c !== cat);
    } else {
      selectedCategories = [...selectedCategories, cat];
    }
  }

  function clearCategories(): void {
    selectedCategories = [];
  }

  function resetFilters() {
    ({ minLevel, selectedCategories, pieceFilter } = activityDefaults());
    selectSession('');
  }

  function selectSession(value: string): void {
    const next = value === '' ? null : value;
    localSessionFilter = next;
    onSelectSession?.(next);
  }

  function selectPiece(value: string): void {
    pieceFilter = value === '' ? null : value;
  }

  function incrementLevelCount(seq: number, level: ActivityLevelName): void {
    if (seq <= countsWatermarkSeq || countedLiveSeqs.has(seq)) return;
    countedLiveSeqs.add(seq);
    levelCounts = { ...levelCounts, [level]: levelCounts[level] + 1 };
  }

  function appendEvent(incoming: ActivityEvent): void {
    incrementLevelCount(incoming.seq, incoming.level);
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
  }

  function jumpToLatest(): void {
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

  function formatErrorDetail(raw: unknown): string | null {
    if (typeof raw === 'string') return raw;
    if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const err = raw as Record<string, unknown>;
    const rawCode = err['code'];
    const code =
      typeof rawCode === 'string' || typeof rawCode === 'number' ? String(rawCode).trim() : '';
    const message = typeof err['message'] === 'string' ? err['message'].trim() : '';
    if (code && message) return `${code}: ${message}`;
    return message || code || null;
  }

  function extractDetail(payload: Record<string, unknown>, title: string): string | null {
    const candidates = [
      payload['detail'],
      payload['resultSummary'],
      payload['outputSummary'],
      formatErrorDetail(payload['error']),
      payload['message'],
      payload['argumentsSummary'],
      payload['inputSummary'],
      payload['reason'],
      payload['summary'],
    ];
    const normalizedTitle = title.trim();
    for (const raw of candidates) {
      if (typeof raw === 'string' && raw.trim().length > 0 && raw.trim() !== normalizedTitle) {
        return raw;
      }
    }
    const keys = Object.keys(payload);
    if (keys.length === 0) return null;
    const isTrivialLifecycleLabelOnly =
      keys.every((k) => k === 'kind' || k === 'label' || k === 'pieceId' || k === 'mirrored') &&
      typeof payload['label'] === 'string' &&
      payload['label'].trim() === normalizedTitle;
    if (isTrivialLifecycleLabelOnly) return null;
    try {
      return JSON.stringify(payload, null, 2);
    } catch {
      return null;
    }
  }

  function isLargeDetail(text: string): boolean {
    return text.length > COLLAPSE_CHARS || text.split('\n').length > COLLAPSE_LINES;
  }

  function previewDetail(text: string): string {
    const clipped = text.split('\n').slice(0, COLLAPSE_LINES).join('\n');
    return clipped.length > COLLAPSE_CHARS ? `${clipped.slice(0, COLLAPSE_CHARS)}…` : clipped;
  }

  function toggleExpandDetail(key: string): void {
    expandedDetails = { ...expandedDetails, [key]: !expandedDetails[key] };
  }

  function toggleCollapseNode(key: string): void {
    collapsedNodes = { ...collapsedNodes, [key]: !collapsedNodes[key] };
  }

  function formatNodeMeta(node: FoldedActivityNode): string | null {
    const parts: string[] = [];
    if (node.status !== 'info') parts.push(node.status);
    if (node.durationMs !== null) parts.push(formatDurationMs(node.durationMs));
    return parts.length > 0 ? parts.join(' · ') : null;
  }

  function formatSessionOption(s: RunDetail['sessions'][number]): string {
    const base = s.local?.passKind ? passKindText(s.local.passKind) : s.role;
    const agent = s.local?.agentName?.trim();
    const withAgent = agent ? `${base} · ${agent}` : base;
    return `${withAgent} (${s.model})`;
  }

  function sessionLabel(sessionRowId: string): string {
    const s = sessionMap.get(sessionRowId);
    if (!s) return sessionRowId.slice(0, 8);
    const pass = s.local?.passKind ? passKindText(s.local.passKind) : s.role;
    const agent = s.local?.agentName?.trim();
    const parts = [pass, ...(agent ? [agent] : []), ...(s.pieceId ? [s.pieceId] : [])];
    return parts.join(' · ');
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
            pollIntervalMs: snapshot.mirrored ? 30_000 : undefined,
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

{#snippet activityNode(node: FoldedActivityNode, depth: number)}
  {@const detail = extractDetail(node.payload, node.title)}
  {@const large = detail !== null && isLargeDetail(detail)}
  {@const detailKey = `node:${node.key}`}
  {@const detailExpanded = Boolean(expandedDetails[detailKey])}
  {@const childrenCollapsed = Boolean(collapsedNodes[node.key])}
  {@const meta = formatNodeMeta(node)}
  <div class="activity-row" data-level={node.level} data-status={node.status} data-depth={depth > 0 ? 'nested' : 'root'}>
    <div class="row-head">
      {#if node.children.length > 0}
        <button
          type="button"
          class="tree-toggle"
          aria-expanded={!childrenCollapsed}
          aria-label={`${childrenCollapsed ? 'Expand' : 'Collapse'} children for ${node.title}`}
          onclick={() => toggleCollapseNode(node.key)}
        >
          {childrenCollapsed ? '▸' : '▾'}
        </button>
      {/if}
      <span class="row-time mono" data-numeric><When at={node.startedAt} /></span>
      <span class="level-tag" data-level={node.level}>{LEVEL_TAGS[node.level]}</span>
      <span class="cat-tag">{CATEGORY_TAGS[node.category]}</span>
      {#if !activeSessionFilter && node.sessionRowId && sessions.length > 1}
        <span class="row-session">{sessionLabel(node.sessionRowId)}</span>
      {/if}
      <span class="row-title">{node.title}</span>
      {#if node.orphanParentId !== null}
        <span class="orphan-badge">{`Parent: ${node.orphanParentId}`}</span>
      {/if}
      {#if meta !== null}
        <span class="row-meta mono" data-status={node.status} data-numeric>{meta}</span>
      {/if}
    </div>
    {#if detail !== null}
      <pre class="row-detail">{large && !detailExpanded ? previewDetail(detail) : detail}</pre>
      {#if large}
        <button
          type="button"
          class="detail-toggle"
          aria-expanded={detailExpanded}
          onclick={() => toggleExpandDetail(detailKey)}
        >
          {detailExpanded ? 'Collapse details' : 'Show full details'}
        </button>
      {/if}
    {/if}
    {#if node.children.length > 0 && !childrenCollapsed}
      <div class="node-children" role="group" aria-label={`Children of ${node.title}`}>
        {#each node.children as child (child.key)}
          {@render activityNode(child, depth + 1)}
        {/each}
      </div>
    {/if}
  </div>
{/snippet}

<section class="sheet activity-panel" class:collapsed aria-label="Run activity">
  <div class="activity-header">
    <div class="header-left">
      <h2>Activity</h2>
      <span class="conn-badge" data-tone={badgeTone} role="status" aria-live="polite">
        <span class="conn-dot" aria-hidden="true"></span>
        {badgeText}
      </span>
    </div>
    <div class="header-right">
      <button type="button" aria-expanded={!collapsed} aria-controls={`${uid}-filters`} onclick={() => { collapsed = !collapsed; }}>Filters</button>
      {#if hasActiveFilters}<button class="quiet-action" type="button" onclick={resetFilters}>Reset filters</button>{/if}
      <div class="segmented" role="group" aria-label="Activity view mode">
        <button
          type="button"
          class="seg-btn"
          aria-pressed={viewMode === 'timeline'}
          onclick={() => { viewMode = 'timeline'; }}
        >
          Timeline
        </button>
        <button
          type="button"
          class="seg-btn"
          aria-pressed={viewMode === 'raw'}
          onclick={() => { viewMode = 'raw'; }}
        >
          Raw log
        </button>
      </div>
    </div>
  </div>

  <aside class="controls-bar" id={`${uid}-filters`} aria-label="Activity filters" hidden={collapsed}>
    <div class="control-row">
      <span class="control-label">Level and above</span>
      <div class="chip-group" role="group" aria-label="Log level">
        {#each LEVELS as lv (lv.id)}
          <button
            type="button"
            class="level-btn"
            data-level={lv.id}
            aria-pressed={minLevel === lv.id}
            onclick={() => { minLevel = lv.id; }}
          >
            <span>{lv.label}</span>
            <span class="level-count" data-numeric>{levelCounts[lv.id]}</span>
          </button>
        {/each}
      </div>
    </div>

    <div class="control-row">
      <span class="control-label">Types</span>
      <div class="chip-group" role="group" aria-label="Filter by event category">
        <button
          type="button"
          class="chip-btn"
          aria-pressed={selectedCategories.length === 0}
          onclick={clearCategories}
        >
          All
        </button>
        {#each CATEGORIES as cat (cat.id)}
          <button
            type="button"
            class="chip-btn"
            aria-pressed={selectedCategories.includes(cat.id)}
            onclick={() => toggleCategory(cat.id)}
          >
            {cat.label}
          </button>
        {/each}
        <button
          type="button"
          class="chip-btn clear-btn"
          disabled={selectedCategories.length === 0}
          onclick={clearCategories}
        >
          Clear
        </button>
      </div>
    </div>

    <div class="control-row scope-row">
      <span class="control-label">Scope</span>
      <div class="scope-selects">
        <select
          aria-label="Filter activity by session"
          value={activeSessionFilter ?? ''}
          onchange={(e) => selectSession(e.currentTarget.value)}
        >
          <option value="">All sessions</option>
          {#each sessions as s (s.id)}
            <option value={s.id}>
              {formatSessionOption(s)}
            </option>
          {/each}
        </select>

        <select
          aria-label="Filter activity by piece"
          value={pieceFilter ?? ''}
          onchange={(e) => selectPiece(e.currentTarget.value)}
        >
          <option value="">All pieces</option>
          {#each pieces as piece (piece.id)}
            <option value={piece.id}>{`Piece ${piece.ordinal}: ${piece.title}`}</option>
          {/each}
        </select>
      </div>
    </div>
  </aside>

  {#if loadError}
    <div class="state-panel error-panel" role="alert">
      <p class="muted">{loadError}</p>
      <button type="button" class="retry-btn" onclick={retryLoad}>Retry</button>
    </div>
  {:else}
    <div class="activity-body-wrap">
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
              class="detail-toggle load-earlier"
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
        {:else if events.length === 0}
          <div class="empty-state">
            {#if hasActiveFilters || totalCount > 0}
              <p class="muted">No activity events match the active filters.</p>
            {:else if isLiveRun && !isTerminalRun}
              <p class="muted">Waiting for run activity…</p>
            {:else}
              <p class="muted">No activity has been recorded for this run yet.</p>
            {/if}
          </div>
        {:else if viewMode === 'timeline'}
          {#each timelineRoots as root (root.key)}
            {@render activityNode(root, 0)}
          {/each}
        {:else}
          {#each chronologicalEvents as ev (ev.seq)}
            {@const detail = extractDetail(ev.payload, ev.title)}
            {@const large = detail !== null && isLargeDetail(detail)}
            {@const detailKey = `raw:${ev.seq}`}
            {@const detailExpanded = Boolean(expandedDetails[detailKey])}
            <div class="raw-row" data-level={ev.level}>
              <div class="row-head">
                <span class="row-time mono" data-numeric><When at={ev.occurredAt} /></span>
                <span class="level-tag" data-level={ev.level}>{LEVEL_TAGS[ev.level]}</span>
                <span class="sdk-badge mono">{ev.sdkType}</span>
                <span class="row-title">{ev.title}</span>
              </div>
              {#if detail !== null}
                <pre class="row-detail">{large && !detailExpanded ? previewDetail(detail) : detail}</pre>
                {#if large}
                  <button
                    type="button"
                    class="detail-toggle"
                    aria-expanded={detailExpanded}
                    onclick={() => toggleExpandDetail(detailKey)}
                  >
                    {detailExpanded ? 'Collapse details' : 'Show full details'}
                  </button>
                {/if}
              {/if}
            </div>
          {/each}
        {/if}
      </div>

      {#if (!autoScroll || browsingHistory) && events.length > 0}
        <button type="button" class="jump-latest" onclick={jumpToLatest}>
          Jump to latest ↓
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
  .controls-bar[hidden] { display: none; }
  .activity-header {
    grid-column: 1 / -1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-block-end: 1px solid var(--line);
    background: var(--surface);
  }
  .header-left,
  .header-right {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  .activity-header h2 {
    margin: 0;
    font-size: var(--text-section);
  }
  .conn-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: var(--radius);
    font-size: var(--text-label);
    font-weight: 600;
    background: var(--slate-fill);
    color: var(--slate-ink);
  }
  .conn-badge[data-tone='live'] {
    background: var(--green-fill);
    color: var(--green-ink);
  }
  .conn-badge[data-tone='warn'] {
    background: var(--amber-fill);
    color: var(--amber-ink);
  }
  .conn-badge[data-tone='info'] {
    background: var(--blue-fill);
    color: var(--blue-ink);
  }
  .conn-dot {
    inline-size: 7px;
    block-size: 7px;
    border-radius: 99px;
    background: currentColor;
  }
  .segmented {
    display: inline-flex;
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .seg-btn {
    border: 0;
    border-radius: 0;
    padding: 4px 10px;
    font-size: var(--text-label);
    background: var(--surface);
    color: var(--muted);
  }
  .seg-btn[aria-pressed='true'] {
    background: var(--action);
    color: var(--surface);
  }
  .controls-bar {
    display: grid;
    align-content: start;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-4);
    padding: var(--space-3);
    border-inline-end: 1px solid var(--line);
    background: var(--canvas);
  }
  .control-row {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-2);
  }
  .scope-row { order: -1; }
  .control-label {
    font-size: var(--text-label);
    font-weight: 650;
    color: var(--muted);
    min-inline-size: 46px;
  }
  .chip-group,
  .scope-selects {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: 2px;
  }
  .scope-selects {
    grid-template-columns: minmax(0, 1fr);
    gap: var(--space-2);
  }
  .scope-selects select { min-inline-size: 0; font-size: var(--text-label); }
  .level-btn { justify-content: space-between; }
  .level-btn,
  .chip-btn {
    display: inline-flex;
    align-items: center;
    gap: 5px;
    min-height: var(--target);
    padding: 2px 6px;
    font-size: var(--text-label);
    border: 1px solid transparent;
    border-radius: var(--radius);
    background: transparent;
    color: var(--muted);
  }
  .level-btn[aria-pressed='true'],
  .chip-btn[aria-pressed='true'] {
    background: var(--selection);
    color: var(--action-hover);
    border-color: var(--action);
  }
  .level-btn[data-level='error'][aria-pressed='true'] {
    background: var(--red-fill);
    color: var(--red-ink);
    border-color: var(--red-ink);
  }
  .level-btn[data-level='warn'][aria-pressed='true'] {
    background: var(--selection);
    border-color: var(--action);
  }
  .chip-btn:hover, .level-btn:hover { background: var(--selection); color: var(--action-hover); }
  @media (max-width: 970px) {
    .activity-panel { grid-template-columns: minmax(0, 1fr); }
    .controls-bar { border: 0; border-block-end: 1px solid var(--line); }
    .chip-group { grid-template-columns: repeat(auto-fit, minmax(98px, 1fr)); }
  }
  .level-count {
    font-size: var(--text-label);
    opacity: 0.85;
  }
  .error-panel {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-4);
  }
  .load-earlier-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  .earlier-error {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-label);
  }
  .activity-body-wrap {
    position: relative;
  }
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
    background: #10141b;
    color: #e6edf3;
    font-family: var(--mono);
  }
  .activity-log:focus-visible {
    outline: 2px solid var(--link);
    outline-offset: -2px;
  }
  .empty-state {
    padding: var(--space-4) 0;
  }
  .empty-state p,
  .trimmed-note {
    margin: 0;
  }
  .trimmed-note {
    font-size: var(--text-label);
    color: var(--muted);
    border-block-end: 1px dashed var(--line);
    padding-block-end: var(--space-1);
  }
  .activity-row,
  .raw-row {
    display: grid;
    gap: var(--space-1);
    padding: 6px 8px;
    border-inline-start: 3px solid var(--line);
    border-radius: 0 var(--radius) var(--radius) 0;
    background: var(--quiet);
  }
  .raw-row {
    background: rgba(255, 255, 255, 0.03);
    border-inline-start-color: #30363d;
  }
  .activity-row[data-level='error'] {
    border-inline-start-color: var(--red-mark);
    background: var(--red-fill);
  }
  .activity-row[data-level='warn'] {
    border-inline-start-color: var(--amber-mark);
    background: var(--amber-fill);
  }
  .activity-row[data-level='debug'],
  .activity-row[data-level='trace'] {
    border-inline-start-color: var(--slate-mark);
  }
  .raw-row[data-level='error'] {
    border-inline-start-color: #f85149;
    background: rgba(248, 81, 73, 0.12);
  }
  .raw-row[data-level='warn'] {
    border-inline-start-color: #d29922;
    background: rgba(210, 153, 34, 0.1);
  }
  .node-children {
    display: grid;
    gap: var(--space-1);
    margin-block-start: var(--space-1);
    margin-inline-start: var(--space-4);
    padding-inline-start: var(--space-3);
    border-inline-start: 1px solid var(--line);
  }
  .row-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 6px;
  }
  .tree-toggle {
    min-height: 22px;
    padding: 0 5px;
    border: 1px solid var(--line);
    background: var(--surface);
    color: var(--ink);
    font-size: var(--text-label);
  }
  .row-time {
    color: var(--muted);
    font-size: var(--text-label);
    flex: none;
  }
  .raw-mode .row-time {
    color: #8b949e;
  }
  .level-tag,
  .cat-tag,
  .sdk-badge,
  .orphan-badge,
  .row-meta {
    font-size: var(--text-label);
    font-weight: 700;
    padding: 1px 6px;
    border-radius: var(--radius);
    flex: none;
  }
  .level-tag {
    background: var(--blue-fill);
    color: var(--blue-ink);
  }
  .level-tag[data-level='error'] {
    background: var(--red-fill);
    color: var(--red-ink);
  }
  .level-tag[data-level='warn'] {
    background: var(--amber-fill);
    color: var(--amber-ink);
  }
  .level-tag[data-level='debug'],
  .level-tag[data-level='trace'] {
    background: var(--slate-fill);
    color: var(--slate-ink);
  }
  .cat-tag {
    background: var(--surface);
    color: var(--muted);
    border: 1px solid var(--line);
  }
  .sdk-badge {
    background: #21262d;
    color: #79c0ff;
    font-weight: 600;
  }
  .orphan-badge {
    background: var(--amber-fill);
    color: var(--amber-ink);
  }
  .row-session {
    font-size: var(--text-label);
    color: var(--muted);
  }
  .row-title {
    font-weight: 500;
    word-break: break-word;
  }
  .row-meta {
    margin-inline-start: auto;
    background: var(--surface);
    color: var(--muted);
    font-weight: 600;
  }
  .row-meta[data-status='succeeded'] {
    background: var(--green-fill);
    color: var(--green-ink);
  }
  .row-meta[data-status='failed'],
  .row-meta[data-status='denied'] {
    background: var(--red-fill);
    color: var(--red-ink);
  }
  .row-detail {
    margin: 2px 0 0;
    padding: 6px 8px;
    border-radius: var(--radius);
    background: var(--surface);
    border: 1px solid var(--line);
    white-space: pre-wrap;
    word-break: break-word;
    font-family: var(--mono);
    font-size: var(--text-label);
    color: var(--ink);
  }
  .raw-mode .row-detail {
    background: rgba(255, 255, 255, 0.05);
    border-color: #30363d;
    color: #c9d1d9;
  }
  .detail-toggle {
    justify-self: start;
    min-height: var(--target);
    padding: 2px 8px;
    font-size: var(--text-label);
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--link);
  }
  .raw-mode .detail-toggle {
    background: #21262d;
    border-color: #30363d;
    color: #79c0ff;
  }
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
  .mono {
    font-family: var(--mono);
  }
</style>
