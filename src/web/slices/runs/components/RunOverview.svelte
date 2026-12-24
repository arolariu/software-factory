<script lang="ts">
  import type { RunDetailDto } from '../../../../shared/slices/runs/schemas.js';
  import { plural } from '../../../shell/queue/scope-sync.js';
  import { creditText } from '../../../shell/ui/units.js';
  import { formatCreditsCompact } from '../control-room-client.js';
  import { activePieceProgress, revisionsOf, roleCostBreakdown, type LivePull, type TabId } from '../model.js';

  const { detail, pull, onFile, onTab }: {
    detail: RunDetailDto; pull: LivePull | null; onFile: (path: string) => void; onTab: (tab: TabId) => void;
  } = $props();
  const usage = $derived(detail.run.usage);
  const costs = $derived(roleCostBreakdown(detail.sessions, detail.costs, detail.costTotals));
  const progress = $derived(activePieceProgress(detail.pieces, detail.run.state));
  const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
</script>

<aside aria-label="Run cost and progress" data-numeric>
  <section class="sheet" aria-label="Measured usage">
    <div class="head"><h2>Measured usage</h2><button type="button" class="quiet-action" onclick={() => onTab('cost')}>Cost details</button></div>
    <div class="body">
      <strong class="total">{usage.measured === null ? 'Not measured' : `${formatCreditsCompact(usage)} credits`}</strong>
      {#each costs.rows as row (row.role)}
        <div class="row">
          <span>{row.label} <span class="muted">· {plural(row.sessions, 'session', 'sessions')}</span></span>
          <strong>{creditText(row.credits, row.missing)}</strong>
        </div>
        <div class="track" aria-hidden="true"><div style:width={`${100 * (row.credits ?? 0) / costs.max}%`}></div></div>
      {/each}
      {#if usage.unmeasuredSessions}<span class="muted">{plural(usage.unmeasuredSessions, 'session', 'sessions')} not reporting yet</span>{/if}
      {#if costs.premiumTotal !== null}
        <div class="row"><span class="muted">Premium requests</span><strong>{fmt.format(costs.premiumTotal)}</strong></div>
      {/if}
    </div>
  </section>
  <section class="sheet" aria-label="Files in PR">
    <div class="head">
      <h2>Files in PR {#if pull}· {pull.files.length}{pull.filesComplete ? '' : '+'}{/if}</h2>
      <button type="button" class="quiet-action" onclick={() => onTab('files')}>Browse files</button>
    </div>
    <div class="body">
      {#each pull?.files.slice(0, 6) ?? [] as file (file.path)}
        <button class="path" type="button" onclick={() => onFile(file.path)}>{file.path}</button>
      {:else}
        <span class="muted">{!detail.pull ? 'No pull request yet.' : pull?.filesComplete ? 'No changed files.' : 'File list unavailable.'}</span>
      {/each}
      {#if pull && !pull.filesComplete}<span class="muted">Partial file list</span>{/if}
    </div>
  </section>
  <section class="sheet" aria-label="Progress">
    <div class="head"><h2>Progress</h2><button class="quiet-action" type="button" onclick={() => onTab('pieces')}>View pieces</button></div>
    <dl class="body">
      <div class="row"><dt>{progress.active ? 'Piece in progress' : 'Pieces'}</dt><dd>{progress.label}</dd></div>
      <div class="row"><dt>Review rounds</dt><dd>{progress.round}</dd></div>
      <div class="row"><dt>Plan revisions</dt><dd>{revisionsOf(detail).length} of 3 used</dd></div>
      <div class="row"><dt>Planner model</dt><dd>{detail.planner.model}</dd></div>
    </dl>
  </section>
</aside>

<style>
  aside, .body { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); font-size: var(--text-label); }
  .body { padding: var(--space-3) var(--space-4); margin: 0; gap: var(--space-2); }
  .head, .row { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-2); }
  .head { align-items: center; padding: var(--space-1) var(--space-4); border-block-end: 1px solid var(--line); }
  h2 { margin: 0; font-size: var(--text-section); }
  .total { font-size: var(--text-title); }
  .track { block-size: 4px; background: var(--quiet); }
  .track div { block-size: 100%; background: var(--chart-1); }
  .path { padding: 2px; min-block-size: var(--target); font: var(--text-label)/1.4 var(--mono); color: var(--link); text-align: start; border: 0; }
  dt { color: var(--muted); }
  dd { margin: 0; font-weight: 650; text-align: end; }
</style>
