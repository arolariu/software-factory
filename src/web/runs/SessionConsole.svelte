<script lang="ts">
  import { tick } from 'svelte';
  import type { ApiDto } from '../../shared/api/schemas.js';
  import When from '../format/When.svelte';
  import {
    openRunConsoleStream,
    readRunConsole,
    type ConsoleConnectionState,
  } from './console-client.js';
  import type { RunDetail } from './control-room-client.js';
  import { passKindText } from './labels.js';

  type ConsoleEvent = ApiDto<'runConsoleEvent'>;
  type FilterKind = 'all' | 'messages' | 'tools' | 'errors';

  const MAX_CLIENT_EVENTS = 2_000;
  const COLLAPSE_LINES = 12;
  const COLLAPSE_CHARS = 800;
  const TERMINAL_STATES = new Set(['completed', 'stopped', 'failed', 'rejected']);

  const {
    runId,
    runState,
    workMode,
    sessions,
    selectedSessionId = null,
    onSelectSession,
    maxEvents = MAX_CLIENT_EVENTS,
  }: {
    runId: string;
    runState: string;
    workMode: string;
    sessions: RunDetail['sessions'];
    selectedSessionId?: string | null;
    onSelectSession?: (id: string | null) => void;
    maxEvents?: number;
  } = $props();

  let events = $state<ConsoleEvent[]>([]);
  let trimmedCount = $state(0);
  let hasEarlier = $state(false);
  let browsingHistory = $state(false);
  let reloadNonce = $state(0);
  let loadingEarlier = $state(false);
  let loading = $state(false);
  let loadError = $state('');
  let streamState = $state<ConsoleConnectionState>('closed');
  let isLiveRun = $state(false);
  let kindFilter = $state<FilterKind>('all');
  let localSessionFilter = $state<string | null>(null);
  let expandedSeqs = $state<Record<number, boolean>>({});
  let autoScroll = $state(true);
  let logEl = $state<HTMLDivElement | null>(null);
  let loadGeneration = 0;
  let earlierController: AbortController | null = null;

  // Primitive $derived flags isolate $effect from parent 8-second poll object refreshes.
  const isFactoryManaged = $derived(workMode === 'factory_managed');
  const activeSessionFilter = $derived(selectedSessionId ?? localSessionFilter);
  const isTerminalRun = $derived(TERMINAL_STATES.has(runState));

  const sessionMap = $derived(new Map(sessions.map((s) => [s.id, s])));

  function matchesFilter(event: ConsoleEvent, filter: FilterKind): boolean {
    if (filter === 'all') return true;
    if (filter === 'messages') {
      return event.kind === 'prompt' || event.kind === 'assistant_message';
    }
    if (filter === 'tools') {
      return (
        event.kind === 'tool_start' ||
        event.kind === 'tool_result' ||
        event.kind === 'permission'
      );
    }
    return (
      event.kind === 'error' ||
      event.kind === 'retry' ||
      (event.kind === 'permission' && event.payload['decision'] === 'reject') ||
      (event.kind === 'tool_result' && event.payload['success'] === false)
    );
  }

  const visibleEvents = $derived(
    events.filter(
      (ev) =>
        (!activeSessionFilter || ev.sessionRowId === activeSessionFilter) &&
        matchesFilter(ev, kindFilter),
    ),
  );

  const badgeText = $derived.by(() => {
    if (!isFactoryManaged) return 'Cloud-hosted';
    if (!isLiveRun || isTerminalRun) return 'Persisted transcript';
    if (streamState === 'live') return 'Live';
    if (streamState === 'reconnecting') return 'Reconnecting…';
    if (streamState === 'connecting') return 'Connecting…';
    return 'Waiting';
  });

  const badgeTone = $derived.by(() => {
    if (streamState === 'live' && isLiveRun && !isTerminalRun) return 'live';
    if (streamState === 'reconnecting') return 'warn';
    return 'muted';
  });

  function appendEvent(incoming: ConsoleEvent): void {
    // While viewing a trimmed historical window, hold live appends until the user jumps back to latest.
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

  function selectSession(value: string): void {
    const next = value === '' ? null : value;
    localSessionFilter = next;
    onSelectSession?.(next);
  }

  function eventSummary(ev: ConsoleEvent): string {
    const summary = ev.payload['summary'];
    if (typeof summary === 'string' && summary.length > 0) return summary;
    return ev.kind;
  }

  function eventDetail(ev: ConsoleEvent): string | null {
    const detail = ev.payload['detail'];
    if (typeof detail !== 'string' || detail.trim().length === 0) return null;
    if (detail.trim() === eventSummary(ev).trim()) return null;
    return detail;
  }

  function isLargeDetail(text: string): boolean {
    return text.length > COLLAPSE_CHARS || text.split('\n').length > COLLAPSE_LINES;
  }

  function previewDetail(text: string): string {
    const lines = text.split('\n');
    const clipped = lines.slice(0, COLLAPSE_LINES).join('\n');
    return clipped.length > COLLAPSE_CHARS ? `${clipped.slice(0, COLLAPSE_CHARS)}…` : clipped;
  }

  function toggleExpand(seq: number): void {
    expandedSeqs = { ...expandedSeqs, [seq]: !expandedSeqs[seq] };
  }

  function rowTone(ev: ConsoleEvent): string {
    if (ev.kind === 'error') return 'error';
    if (ev.kind === 'retry' || ev.kind === 'truncated') return 'warn';
    if (ev.kind === 'permission') {
      return ev.payload['decision'] === 'reject' ? 'error' : 'permission';
    }
    if (ev.kind === 'tool_result') {
      return ev.payload['success'] === false ? 'error' : 'tool';
    }
    if (ev.kind === 'tool_start') return 'tool';
    if (ev.kind === 'assistant_message') return 'assistant';
    if (ev.kind === 'prompt') return 'prompt';
    return 'status';
  }

  function kindBadge(ev: ConsoleEvent): string {
    switch (ev.kind) {
      case 'tool_start':
        return 'TOOL';
      case 'tool_result':
        return ev.payload['success'] === false ? 'TOOL ERR' : 'RESULT';
      case 'assistant_message':
        return 'AGENT';
      case 'permission':
        return ev.payload['decision'] === 'reject' ? 'DENIED' : 'ALLOW';
      case 'prompt':
        return 'PROMPT';
      case 'retry':
        return 'RETRY';
      case 'usage':
        return 'USAGE';
      case 'error':
        return 'ERROR';
      case 'truncated':
        return 'CAP';
      default:
        return 'STATUS';
    }
  }

  function sessionLabel(sessionRowId: string): string {
    const s = sessionMap.get(sessionRowId);
    if (!s) return sessionRowId.slice(0, 8);
    const pass = s.local?.passKind ? passKindText(s.local.passKind) : s.role;
    return s.pieceId ? `${pass} · ${s.pieceId}` : pass;
  }

  async function loadEarlier(): Promise<void> {
    const oldest = events[0]?.seq;
    if (loadingEarlier || !hasEarlier || oldest === undefined) return;
    const gen = loadGeneration;
    earlierController?.abort();
    const ac = new AbortController();
    earlierController = ac;
    loadingEarlier = true;
    try {
      const page = await readRunConsole(
        runId,
        { sessionId: activeSessionFilter, beforeSeq: oldest, limit: Math.min(500, maxEvents) },
        ac.signal,
      );
      if (gen !== loadGeneration || ac.signal.aborted) return;
      const existing = new Set(events.map((e) => e.seq));
      const fresh = page.events.filter((e) => !existing.has(e.seq));
      if (fresh.length > 0) {
        const combined = [...fresh, ...events];
        if (combined.length > maxEvents) {
          // Keep the newly loaded historical page at the front of the bounded window so older history stays reachable.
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
      loadError = 'Could not load earlier console output.';
    } finally {
      if (earlierController === ac) {
        earlierController = null;
        loadingEarlier = false;
      }
    }
  }

  $effect(() => {
    const enabled = isFactoryManaged;
    const terminal = isTerminalRun;
    const targetRunId = runId;
    const filterId = activeSessionFilter;
    void reloadNonce;

    loadGeneration += 1;
    earlierController?.abort();
    earlierController = null;
    loadingEarlier = false;
    browsingHistory = false;

    if (!enabled) {
      events = [];
      hasEarlier = false;
      isLiveRun = false;
      streamState = 'closed';
      return;
    }

    const ac = new AbortController();
    let streamHandle: { close(): void } | null = null;
    loading = true;
    loadError = '';
    events = [];
    trimmedCount = 0;
    hasEarlier = false;

    void (async () => {
      try {
        // Bounded tail read loads the latest events in one request; older pages load on demand.
        const snapshot = await readRunConsole(
          targetRunId,
          { sessionId: filterId, tail: true, limit: Math.min(500, maxEvents) },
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
        trimmedCount = omitted;
        hasEarlier = Boolean(snapshot.hasEarlier) || omitted > 0;
        isLiveRun = snapshot.live;
        loading = false;
        if (autoScroll) {
          await tick();
          if (ac.signal.aborted) return;
          scrollToBottom();
        }
        // Recheck cancellation right before opening EventSource (handles cleanup during await tick()).
        if (ac.signal.aborted) return;

        if (snapshot.live && !terminal) {
          streamHandle = openRunConsoleStream(targetRunId, {
            sessionId: filterId,
            afterSeq: snapshot.nextSeq ?? 0,
            onEvent: appendEvent,
            onDone: () => {
              isLiveRun = false;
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
        loadError = 'Could not load session console output.';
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

<section class="sheet console-panel" aria-label="Copilot session console">
  <div class="console-toolbar">
    <div class="toolbar-left">
      <span class="conn-badge" data-tone={badgeTone} role="status" aria-live="polite">
        <span class="conn-dot" aria-hidden="true"></span>
        {badgeText}
      </span>
      {#if workMode === 'factory_managed'}
        <select
          aria-label="Filter console by session"
          value={activeSessionFilter ?? ''}
          onchange={(e) => selectSession(e.currentTarget.value)}
        >
          <option value="">All sessions</option>
          {#each sessions as s (s.id)}
            <option value={s.id}>
              {s.local?.passKind ? `${passKindText(s.local.passKind)} (${s.model})` : `${s.role} (${s.model})`}
            </option>
          {/each}
        </select>
      {/if}
    </div>
    {#if workMode === 'factory_managed'}
      <div class="filter-chips" role="group" aria-label="Filter console events">
        {#each [
          ['all', 'All'],
          ['messages', 'Messages'],
          ['tools', 'Tools'],
          ['errors', 'Errors'],
        ] as const as [id, label] (id)}
          <button
            type="button"
            class="chip-btn"
            aria-pressed={kindFilter === id}
            onclick={() => { kindFilter = id; }}
          >
            {label}
          </button>
        {/each}
      </div>
    {/if}
  </div>

  {#if workMode !== 'factory_managed'}
    <div class="state-panel">
      <p class="state-heading">Live console unavailable</p>
      <p class="muted">
        Live console streaming is available for Factory-managed local Copilot SDK runs. For GitHub-managed runs, open the task link from the Sessions tab.
      </p>
    </div>
  {:else if loadError}
    <div class="state-panel" role="alert">
      <p class="muted">{loadError}</p>
    </div>
  {:else}
    <div class="console-body-wrap">
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div
        class="console-log"
        role="log"
        aria-live="off"
        aria-label="Session output stream"
        tabindex="0"
        bind:this={logEl}
        onscroll={handleScroll}
      >
        {#if hasEarlier && !loading && events.length > 0}
          <button
            type="button"
            class="detail-toggle"
            disabled={loadingEarlier}
            onclick={() => { void loadEarlier(); }}
          >
            {loadingEarlier ? 'Loading earlier…' : 'Load earlier events'}
          </button>
        {/if}

        {#if trimmedCount > 0}
          <p class="trimmed-note">{`Earlier output trimmed (${trimmedCount} lines omitted from view).`}</p>
        {/if}

        {#if loading}
          <p class="console-empty">Loading session console…</p>
        {:else if visibleEvents.length === 0}
          {#if isLiveRun && !isTerminalRun}
            <p class="console-empty">Waiting for local Copilot session output…</p>
          {:else}
            <p class="console-empty">No session console events were recorded for this filter.</p>
          {/if}
        {:else}
          {#each visibleEvents as ev (ev.seq)}
            {@const detail = eventDetail(ev)}
            {@const large = detail !== null && isLargeDetail(detail)}
            {@const expanded = Boolean(expandedSeqs[ev.seq])}
            <div class="console-row" data-tone={rowTone(ev)}>
              <div class="row-head">
                <span class="row-time"><When at={ev.occurredAt} /></span>
                <span class="row-kind" data-tone={rowTone(ev)}>{kindBadge(ev)}</span>
                {#if !activeSessionFilter && sessions.length > 1}
                  <span class="row-session">{sessionLabel(ev.sessionRowId)}</span>
                {/if}
                <span class="row-summary">{eventSummary(ev)}</span>
              </div>
              {#if detail !== null}
                <pre class="row-detail">{large && !expanded ? previewDetail(detail) : detail}</pre>
                {#if large}
                  <button
                    type="button"
                    class="detail-toggle"
                    onclick={() => toggleExpand(ev.seq)}
                  >
                    {expanded ? 'Collapse output' : 'Show full output'}
                  </button>
                {/if}
              {/if}
            </div>
          {/each}
        {/if}
      </div>

      {#if (!autoScroll || browsingHistory) && visibleEvents.length > 0}
        <button type="button" class="jump-latest" onclick={jumpToLatest}>
          Jump to latest ↓
        </button>
      {/if}
    </div>
  {/if}
</section>

<style>
  .console-panel {
    display: grid;
    gap: 0;
    overflow: hidden;
  }
  .console-toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2) var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-block-end: 1px solid var(--line);
    background: var(--surface);
  }
  .toolbar-left {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  .conn-badge {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    padding: 3px 10px;
    border-radius: 99px;
    font-size: var(--text-label);
    font-weight: 600;
    background: var(--well);
    color: var(--ink-muted);
  }
  .conn-badge[data-tone='live'] {
    background: var(--green-fill);
    color: var(--green-ink);
  }
  .conn-badge[data-tone='warn'] {
    background: var(--amber-fill);
    color: var(--amber-ink);
  }
  .conn-dot {
    inline-size: 7px;
    block-size: 7px;
    border-radius: 99px;
    background: currentColor;
  }
  .filter-chips {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-1);
  }
  .chip-btn {
    padding: 4px 10px;
    font-size: var(--text-label);
    border: 1px solid var(--stroke);
    border-radius: 99px;
    background: var(--surface);
    color: var(--ink-muted);
    cursor: pointer;
  }
  .chip-btn[aria-pressed='true'] {
    background: var(--ink);
    color: var(--surface);
    border-color: var(--ink);
  }
  .console-body-wrap {
    position: relative;
  }
  .console-log {
    max-block-size: 540px;
    min-block-size: 260px;
    overflow-y: auto;
    padding: var(--space-3) var(--space-4);
    background: #10141b;
    color: #e6edf3;
    font-family: var(--font-mono, ui-monospace, SFMono-Regular, Menlo, Consolas, monospace);
    font-size: var(--text-body);
    line-height: 1.5;
    display: grid;
    align-content: start;
    gap: 8px;
  }
  .console-log:focus-visible {
    outline: 2px solid var(--blue-mark);
    outline-offset: -2px;
  }
  .console-empty,
  .trimmed-note {
    margin: 0;
    color: #8b949e;
  }
  .trimmed-note {
    font-size: var(--text-label);
    border-block-end: 1px dashed #30363d;
    padding-block-end: 6px;
  }
  .console-row {
    display: grid;
    gap: 4px;
    padding: 4px 8px;
    border-inline-start: 3px solid #30363d;
    border-radius: 0 4px 4px 0;
  }
  .console-row[data-tone='error'] {
    border-inline-start-color: #f85149;
    background: rgba(248, 81, 73, 0.1);
  }
  .console-row[data-tone='warn'] {
    border-inline-start-color: #d29922;
    background: rgba(210, 153, 34, 0.09);
  }
  .console-row[data-tone='assistant'] {
    border-inline-start-color: #58a6ff;
    background: rgba(88, 166, 255, 0.08);
  }
  .console-row[data-tone='tool'] {
    border-inline-start-color: #3fb950;
  }
  .console-row[data-tone='permission'] {
    border-inline-start-color: #a371f7;
  }
  .row-head {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    gap: 8px;
  }
  .row-time {
    color: #8b949e;
    font-size: var(--text-label);
    flex: none;
  }
  .row-kind {
    font-size: var(--text-label);
    font-weight: 700;
    padding: 1px 6px;
    border-radius: 4px;
    background: #21262d;
    color: #c9d1d9;
    flex: none;
  }
  .row-kind[data-tone='error'] {
    background: rgba(248, 81, 73, 0.25);
    color: #ff7b72;
  }
  .row-kind[data-tone='warn'] {
    background: rgba(210, 153, 34, 0.25);
    color: #e3b341;
  }
  .row-kind[data-tone='assistant'] {
    background: rgba(88, 166, 255, 0.2);
    color: #79c0ff;
  }
  .row-kind[data-tone='tool'] {
    background: rgba(63, 185, 80, 0.2);
    color: #56d364;
  }
  .row-session {
    color: #8b949e;
    font-size: var(--text-label);
  }
  .row-summary {
    color: #e6edf3;
    word-break: break-word;
  }
  .row-detail {
    margin: 2px 0 0;
    padding: 6px 8px;
    background: rgba(255, 255, 255, 0.04);
    border-radius: 4px;
    white-space: pre-wrap;
    word-break: break-word;
    color: #c9d1d9;
    font: inherit;
  }
  .detail-toggle {
    justify-self: start;
    padding: 2px 8px;
    font-size: var(--text-label);
    border: 1px solid #30363d;
    border-radius: 4px;
    background: #21262d;
    color: #79c0ff;
    cursor: pointer;
  }
  .jump-latest {
    position: absolute;
    inset-block-end: 12px;
    inset-inline-end: 16px;
    padding: 5px 12px;
    border-radius: 99px;
    border: 1px solid #30363d;
    background: #1f6feb;
    color: #ffffff;
    font-size: var(--text-label);
    font-weight: 600;
    cursor: pointer;
  }
</style>
