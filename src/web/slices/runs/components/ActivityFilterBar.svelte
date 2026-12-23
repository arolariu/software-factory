<script lang="ts">
  import type { RunActivityDto } from '../../../../shared/slices/runs/schemas.js';
  import {
    ACTIVITY_CATEGORY_OPTIONS,
    ACTIVITY_LEVEL_OPTIONS,
  } from '../constants.js';
  import type { RunDetail } from '../control-room-client.js';
  import { passKindText } from '../labels.js';
  import type { ActivityCategory, ActivityLevelName } from '../../../../shared/slices/runs/constants.js';

  type LevelCounts = RunActivityDto['levelCounts'];

  let {
    id,
    badgeText,
    badgeTone,
    frozen, canFreeze, unreadCount, onFreeze,
    hasActiveFilters,
    collapsed = $bindable(false),
    viewMode = $bindable<'timeline' | 'raw'>('timeline'),
    levelCounts,
    sessions,
    pieces,
    activeSessionFilter,
    minLevel = $bindable('info'),
    selectedCategories = $bindable<ActivityCategory[]>([]),
    pieceFilter = $bindable<string | null>(null),
    onSelectSession,
    onResetFilters,
  }: {
    id: string;
    badgeText: string;
    badgeTone: 'muted' | 'info' | 'warn' | 'live';
    frozen: boolean; canFreeze: boolean; unreadCount: number; onFreeze: () => void;
    hasActiveFilters: boolean;
    collapsed?: boolean;
    viewMode?: 'timeline' | 'raw';
    levelCounts: LevelCounts;
    sessions: RunDetail['sessions'];
    pieces: RunDetail['pieces'];
    activeSessionFilter: string | null;
    minLevel?: ActivityLevelName;
    selectedCategories?: ActivityCategory[];
    pieceFilter?: string | null;
    onSelectSession: (value: string) => void;
    onResetFilters: () => void;
  } = $props();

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

  function selectPiece(value: string): void {
    pieceFilter = value === '' ? null : value;
  }

  function formatSessionOption(s: RunDetail['sessions'][number]): string {
    const base = s.local?.passKind ? passKindText(s.local.passKind) : s.role;
    const agent = s.local?.agentName?.trim();
    const withAgent = agent ? `${base} · ${agent}` : base;
    return `${withAgent} (${s.model})`;
  }
</script>

<div class="activity-header">
  <div class="header-left">
    <h2>Activity</h2>
    <span class="conn-badge" data-tone={badgeTone} role="status" aria-live="polite">
      <span class="conn-dot" aria-hidden="true"></span>
      {badgeText}
    </span>
  </div>
  <div class="header-right">
    {#if frozen}<span data-numeric>Frozen · {unreadCount} new</span>{/if}
    {#if canFreeze || frozen}<button type="button" onclick={onFreeze}>{frozen ? 'Resume live view' : 'Freeze view'}</button>{/if}
    <button type="button" aria-expanded={!collapsed} aria-controls={id} onclick={() => { collapsed = !collapsed; }}>Filters</button>
    {#if hasActiveFilters}<button class="quiet-action" type="button" onclick={onResetFilters}>Reset filters</button>{/if}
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

<aside class="controls-bar" {id} aria-label="Activity filters" hidden={collapsed}>
  <div class="control-row">
    <span class="control-label">Level and above</span>
    <div class="chip-group" role="group" aria-label="Log level">
      {#each ACTIVITY_LEVEL_OPTIONS as lv (lv.id)}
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
      {#each ACTIVITY_CATEGORY_OPTIONS as cat (cat.id)}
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
        onchange={(e) => onSelectSession(e.currentTarget.value)}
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

<style>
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
  .conn-badge[data-tone='live'] { background: var(--green-fill); color: var(--green-ink); }
  .conn-badge[data-tone='warn'] { background: var(--slate-fill); color: var(--slate-ink); }
  .conn-badge[data-tone='info'] { background: var(--blue-fill); color: var(--blue-ink); }
  .conn-dot { inline-size: 7px; block-size: 7px; border-radius: 99px; background: currentColor; }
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
  .seg-btn[aria-pressed='true'] { background: var(--action); color: var(--surface); }
  .controls-bar[hidden] { display: none; }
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
  .level-count {
    font-size: var(--text-label);
    opacity: 0.85;
  }
  @media (max-width: 970px) {
    .controls-bar { border: 0; border-block-end: 1px solid var(--line); }
    .chip-group { grid-template-columns: repeat(auto-fit, minmax(98px, 1fr)); }
  }
</style>
