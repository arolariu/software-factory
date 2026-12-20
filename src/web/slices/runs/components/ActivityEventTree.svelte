<script lang="ts">
  import type { RunActivityEventDto } from '../../../../shared/slices/runs/schemas.js';
  import When from '../../../shell/ui/When.svelte';
  import HighlightText from '../../../shell/ui/HighlightText.svelte';
  import { formatActivityNodeMeta } from '../activity-model.js';
  import { ACTIVITY_CATEGORY_TAGS, ACTIVITY_LEVEL_TAGS } from '../constants.js';
  import type { RunDetail } from '../control-room-client.js';
  import { passKindText } from '../labels.js';
  import type { FoldedActivityNode } from '../types.js';
  import ActivityPayloadInspector from './ActivityPayloadInspector.svelte';

  type ActivityEvent = RunActivityEventDto;

  const {
    viewMode,
    timelineRoots,
    chronologicalEvents,
    sessions,
    activeSessionFilter,
    query,
    contextSeq, surrounding, onContext,
  }: {
    viewMode: 'timeline' | 'raw';
    timelineRoots: readonly FoldedActivityNode[];
    chronologicalEvents: readonly ActivityEvent[];
    sessions: RunDetail['sessions'];
    activeSessionFilter: string | null;
    query: string;
    contextSeq: number | null; surrounding: readonly ActivityEvent[]; onContext: (seq: number) => void;
  } = $props();

  let expandedDetails = $state<Record<string, boolean>>({});
  let collapsedNodes = $state<Record<string, boolean>>({});

  const sessionMap = $derived(new Map(sessions.map((s) => [s.id, s])));

  function toggleCollapseNode(key: string): void {
    collapsedNodes = { ...collapsedNodes, [key]: !collapsedNodes[key] };
  }

  function sessionLabel(sessionRowId: string): string {
    const s = sessionMap.get(sessionRowId);
    if (!s) return sessionRowId.slice(0, 8);
    const pass = s.local?.passKind ? passKindText(s.local.passKind) : s.role;
    const agent = s.local?.agentName?.trim();
    const parts = [pass, ...(agent ? [agent] : []), ...(s.pieceId ? [s.pieceId] : [])];
    return parts.join(' · ');
  }
</script>

{#snippet context(seq: number)}
  {#if query}
    <button type="button" class="context-toggle" aria-expanded={seq === contextSeq}
      onclick={() => onContext(seq)}>{seq === contextSeq ? 'Hide' : 'Show'} surrounding events</button>
    {#if seq === contextSeq}
      <section aria-label="Surrounding events" class="surrounding">
        <strong>Loaded context</strong>
        {#each surrounding as event (event.seq)}
          <div><span>{event.seq === seq ? 'Match' : 'Context'} · <When at={event.occurredAt} /></span> {event.title}</div>
        {/each}
      </section>
    {/if}
  {/if}
{/snippet}

{#snippet activityNode(node: FoldedActivityNode, depth: number)}
  {@const childrenCollapsed = Boolean(collapsedNodes[node.key])}
  {@const meta = formatActivityNodeMeta(node)}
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
      <span class="level-tag" data-level={node.level}>{ACTIVITY_LEVEL_TAGS[node.level]}</span>
      <span class="cat-tag">{ACTIVITY_CATEGORY_TAGS[node.category]}</span>
      {#if !activeSessionFilter && node.sessionRowId && sessions.length > 1}
        <span class="row-session">{sessionLabel(node.sessionRowId)}</span>
      {/if}
      <span class="row-title"><HighlightText text={node.title} {query} /></span>
      {#if node.orphanParentId !== null}
        <span class="orphan-badge">{`Parent: ${node.orphanParentId}`}</span>
      {/if}
      {#if meta !== null}
        <span class="row-meta mono" data-status={node.status} data-numeric>{meta}</span>
      {/if}
    </div>
    <ActivityPayloadInspector {query}
      payload={node.payload}
      title={node.title}
      detailKey={`node:${node.key}`}
      bind:expandedDetails
    />
    {@render context(node.firstSeq)}
    {#if node.children.length > 0 && !childrenCollapsed}
      <div class="node-children" role="group" aria-label={`Children of ${node.title}`}>
        {#each node.children as child (child.key)}
          {@render activityNode(child, depth + 1)}
        {/each}
      </div>
    {/if}
  </div>
{/snippet}

{#if viewMode === 'timeline'}
  {#each timelineRoots as root (root.key)}
    {@render activityNode(root, 0)}
  {/each}
{:else}
  {#each chronologicalEvents as ev (ev.seq)}
    <div class="raw-row" data-level={ev.level}>
      <div class="row-head">
        <span class="row-time raw-time mono" data-numeric><When at={ev.occurredAt} /></span>
        <span class="level-tag" data-level={ev.level}>{ACTIVITY_LEVEL_TAGS[ev.level]}</span>
        <span class="sdk-badge mono">{ev.sdkType}</span>
        <span class="row-title"><HighlightText text={ev.title} {query} /></span>
      </div>
      <ActivityPayloadInspector {query}
        payload={ev.payload}
        title={ev.title}
        detailKey={`raw:${ev.seq}`}
        rawMode
        bind:expandedDetails
      />
      {@render context(ev.seq)}
    </div>
  {/each}
{/if}

<style>
  .context-toggle { justify-self: start; font-size: var(--text-label); }
  .surrounding { padding: var(--space-2); border: 1px solid var(--line); white-space: pre-wrap; overflow-wrap: anywhere; }
  .surrounding span { color: var(--muted); font-size: var(--text-label); }
  .raw-row .surrounding :global(span), .raw-row .surrounding :global(time) { color: var(--log-muted); }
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
  .raw-row :global(:focus-visible) { outline-color: var(--log-focus); }
  .activity-row[data-level='error'] {
    border-inline-start-color: var(--red-mark);
    background: var(--red-fill);
  }
  .activity-row[data-level='warn'] {
    border-inline-start-color: var(--slate-mark);
    background: var(--quiet);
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
    border-inline-start-color: var(--log-muted);
    background: color-mix(in srgb, var(--log-muted) 8%, var(--log-bg));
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
  .raw-time { color: var(--log-muted); }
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
    background: var(--slate-fill);
    color: var(--slate-ink);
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
    background: var(--slate-fill);
    color: var(--slate-ink);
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
  .mono {
    font-family: var(--mono);
  }
</style>
