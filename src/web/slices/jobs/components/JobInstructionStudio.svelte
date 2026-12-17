<script lang="ts">
  import { lineDiff } from '../../../../shared/core/line-diff.js';
  import { tabKeys } from '../../../shell/ui/keys.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import { LEDGER_FILTERS, STUDIO_TABS } from '../constants.js';
  import {
    formatDuration,
    formatRunCredits,
    formatShortDate,
    outcomeLabel,
    pendingDraftCount,
    runAriaLabel,
    runPendingDraftCount,
    runTileMetric,
    runTileTone,
    type JobExecution,
    type LedgerFilter,
    type ScheduledJob,
    type StudioTab,
  } from '../model.js';
  import JobRunEvidence from './JobRunEvidence.svelte';
  import { studioSave } from '../../../shell/ui/keys.js';

  let {
    uid,
    job,
    busy,
    studioTab = $bindable(),
    editorExpanded = $bindable(),
    inspectedVersion,
    diffBaseVersion = $bindable(),
    draftInstructions = $bindable(),
    changeNote = $bindable(),
    ledgerFilter = $bindable(),
    selectedRunNumber = $bindable(),
    latestRun,
    onSelectVersion,
    onDiscardInstructionEdits,
    onSaveNewVersion,
  }: {
    uid: string;
    job: ScheduledJob;
    busy: boolean;
    studioTab: StudioTab;
    editorExpanded: boolean;
    inspectedVersion: number | null;
    diffBaseVersion: number | null;
    draftInstructions: string;
    changeNote: string;
    ledgerFilter: LedgerFilter;
    selectedRunNumber: number | null;
    latestRun: JobExecution | undefined;
    onSelectVersion: (entry: ScheduledJob['versions'][number]) => void;
    onDiscardInstructionEdits: (latestInstructions: string) => void;
    onSaveNewVersion: (latestVersion: number) => void;
  } = $props();

  const latest = $derived(job.versions.at(-1) ?? null);
  const latestVersion = $derived(latest?.version ?? 0);
  const latestInstructions = $derived(latest?.instructions ?? '');
  const instructionsDirty = $derived(
    latest !== null && inspectedVersion === latestVersion && draftInstructions !== latestInstructions,
  );
  const activeDiff = $derived.by(() => {
    if (job.versions.length < 2) return null;
    const targetVer = job.versions.at(-1)!;
    const baseVer = job.versions.find((v) => v.version === diffBaseVersion) ?? job.versions.at(-2)!;
    return {
      from: baseVer.version,
      to: targetVer.version,
      lines: lineDiff(baseVer.instructions, targetVer.instructions) ?? [],
    };
  });
</script>

<div class="studio-panel" aria-label="Instructions and execution output" use:studioSave>
  <div class="studio-tabs" role="tablist" aria-label="Job details" use:tabKeys={(i) => { studioTab = STUDIO_TABS[i]!; }}>
    <button
      type="button"
      role="tab"
      aria-selected={studioTab === 'instructions'}
      tabindex={studioTab === 'instructions' ? 0 : -1}
      class="studio-tab"
      class:on={studioTab === 'instructions'}
      class:dirty={instructionsDirty || !!changeNote}
      onclick={() => { studioTab = 'instructions'; }}
    >
      {`Instructions (v${latestVersion})`}
    </button>
    <button
      type="button"
      role="tab"
      aria-selected={studioTab === 'diff'}
      tabindex={studioTab === 'diff' ? 0 : -1}
      class="studio-tab"
      class:on={studioTab === 'diff'}
      disabled={job.versions.length < 2}
      onclick={() => { studioTab = 'diff'; }}
    >
      {`Diff${activeDiff ? ` v${activeDiff.from} → v${activeDiff.to}` : ''}`}
    </button>
    <button
      type="button"
      role="tab"
      aria-selected={studioTab === 'last-run'}
      tabindex={studioTab === 'last-run' ? 0 : -1}
      class="studio-tab"
      class:on={studioTab === 'last-run'}
      onclick={() => { studioTab = 'last-run'; }}
    >Last Run</button>
    <button
      type="button"
      role="tab"
      class="studio-tab"
      class:on={studioTab === 'history'}
      aria-selected={studioTab === 'history'}
      tabindex={studioTab === 'history' ? 0 : -1}
      onclick={() => { studioTab = 'history'; }}
    >
      Last job runs
      {#if pendingDraftCount(job)}<span aria-hidden="true" class="tab-amber" data-numeric>{pendingDraftCount(job)}</span>{/if}
    </button>
    <button
      type="button"
      class="expand-btn"
      onclick={() => { editorExpanded = !editorExpanded; }}
    >
      {editorExpanded ? 'Show contract' : 'Expand'}
    </button>
  </div>

  {#if studioTab === 'instructions'}
    <div class="studio-body">
      <div class="version-bar" aria-label="Instruction versions">
        <span class="muted">History:</span>
        {#each [...job.versions].reverse() as ver (ver.version)}
          <button
            type="button"
            class="version-pill mono"
            class:current={inspectedVersion === ver.version}
            title={ver.note}
            onclick={() => onSelectVersion(ver)}
          >
            {`v${ver.version}`}
          </button>
        {/each}
        <span class="muted char-count" data-numeric>{`${draftInstructions.length} chars`}</span>
      </div>

      {#if inspectedVersion !== null && inspectedVersion < latestVersion}
        <p class="notice" role="status">
          {`Viewing historical version v${inspectedVersion}. Editing and saving will create v${latestVersion + 1} from this text.`}
        </p>
      {/if}

      <label class="sr-only" for={`${uid}-inst`}>Session instructions in Markdown</label>
      <textarea
        id={`${uid}-inst`}
        class="instructions-area"
        bind:value={draftInstructions}
      ></textarea>

      <div class="studio-foot">
        <label class="sr-only" for={`${uid}-note`}>Version change note</label>
        <input
          id={`${uid}-note`}
          type="text"
          class="note-input"
          placeholder="Change note for next version (optional)…"
          bind:value={changeNote}
        />
        <div class="foot-actions">
          {#if instructionsDirty}
            <button type="button" onclick={() => onDiscardInstructionEdits(latestInstructions)}>Discard edits</button>
          {/if}
          <button
            type="button"
            class="primary"
            disabled={busy || latest === null || !draftInstructions.trim() || (inspectedVersion === latestVersion && !instructionsDirty)}
            data-save={instructionsDirty ? '' : undefined} onclick={() => onSaveNewVersion(latestVersion)}
          >
            {`Save as v${latestVersion + 1}`}
          </button>
        </div>
      </div>
    </div>
  {:else if studioTab === 'diff'}
    {@const diff = activeDiff!}
    <div class="studio-body">
      <div class="diff-head">
        <label for={`${uid}-diff-base`}>Compare against:</label>
        <select
          id={`${uid}-diff-base`}
          value={diff.from}
          onchange={(event) => { diffBaseVersion = Number(event.currentTarget.value); }}
        >
          {#each job.versions.slice(0, -1) as ver (ver.version)}
            <option value={ver.version}>{`v${ver.version} — ${ver.note}`}</option>
          {/each}
        </select>
        <span class="mono muted">{`→ v${diff.to} (current)`}</span>
      </div>
      <div class="diff-view" role="region" aria-label="Instruction line diff">
        {#each diff.lines as line, idx (idx)}
          <div class="diff-line" data-kind={line.kind}>
            <span class="diff-sign" aria-hidden="true">{line.kind === 'added' ? '+' : line.kind === 'removed' ? '-' : ' '}</span>
            <span>{line.text || ' '}</span>
          </div>
        {/each}
      </div>
    </div>
  {:else if studioTab === 'last-run'}
    <section class="studio-body" aria-label="Latest execution">
      {#if latestRun}<JobRunEvidence {job} execution={latestRun} />
      {:else}<p>No run output yet</p>{/if}
    </section>
  {:else}
    <section class="studio-body" aria-label="Execution ledger">
      <div class="segmented ledger-filters" role="group" aria-label="Filter job runs">
        {#each LEDGER_FILTERS as result (result)}
          <button type="button" class:on={ledgerFilter === result} aria-pressed={ledgerFilter === result}
            onclick={() => { ledgerFilter = result; }}>{result}</button>
        {/each}
      </div>
      {#each job.executions.toReversed().filter((run) => ledgerFilter === 'All' ||
        (ledgerFilter === 'Pending' ? runPendingDraftCount(run) > 0 : run.outcome === 'failed')) as execution (execution.runKey)}
        <button type="button" class="ledger-row" aria-pressed={selectedRunNumber === execution.number}
          aria-label={`Pin ${runAriaLabel(execution)}`} onclick={() => { selectedRunNumber = execution.number; }}>
          <strong>{`#${execution.number}`}</strong>
          <span>{`${formatShortDate(execution.startedAt)} · v${execution.version} · ${formatDuration(execution.durationSec)}`}</span>
          <span data-numeric>{formatRunCredits(execution)}</span>
          <StatusChip status={{ family: runTileTone(execution.outcome), label: outcomeLabel(execution.outcome) }} />
          {#if runPendingDraftCount(execution)}<span class="pending-count">{runTileMetric(execution)}</span>{/if}
        </button>
      {:else}<p>{job.executions.length ? 'No job runs match this filter.' : 'No executions recorded yet.'}</p>{/each}
    </section>
  {/if}
</div>

<style>
  .studio-panel { display: flex; flex-direction: column; min-inline-size: 0; min-block-size: 0; background: var(--surface); }
  .studio-tabs {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-2) var(--space-3) 0;
    border-block-end: 1px solid var(--line);
    background: var(--quiet);
    overflow-x: auto;
  }
  .studio-tab {
    flex: none;
    white-space: nowrap;
    border: 0;
    border-radius: var(--radius) var(--radius) 0 0;
    border-block-end: 2px solid transparent;
    background: transparent;
    color: var(--muted);
    padding: var(--space-2) var(--space-2);
    font-size: var(--text-label);
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
  }
  .studio-tab.on { background: var(--surface); color: var(--action-hover); border-block-end-color: var(--action); }
  .tab-amber {
    padding: 0 var(--space-2);
    border-radius: var(--radius);
    background: var(--amber-fill);
    color: var(--amber-ink);
    font-size: var(--text-label);
  }
  .expand-btn {
    flex: none;
    white-space: nowrap;
    margin-inline-start: auto;
    margin-block-end: var(--space-1);
    min-height: var(--target);
    padding: 0 var(--space-2);
    font-size: var(--text-label);
  }
  .studio-body {
    padding: var(--space-4) var(--space-5);
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    flex: 1;
    overflow: auto;
    min-inline-size: 0;
  }
  .version-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-label);
  }
  .version-pill {
    min-height: var(--target);
    padding: 0 var(--space-3);
    font-size: var(--text-label);
    border-color: var(--line);
    color: var(--muted);
  }
  .version-pill.current {
    background: var(--selection);
    border-color: var(--action);
    color: var(--action-hover);
  }
  .char-count { margin-inline-start: auto; }
  .instructions-area {
    flex: 1;
    min-block-size: 126px;
    inline-size: 100%;
    resize: vertical;
    font: var(--text-body)/1.5 var(--mono);
  }
  .studio-foot {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }
  .note-input { flex: 1 1 200px; min-inline-size: 0; }
  .foot-actions { display: flex; gap: var(--space-2); }
  .diff-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    font-size: var(--text-label);
  }
  .diff-view {
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    overflow: auto;
    max-block-size: 380px;
    font: var(--text-label)/1.5 var(--mono);
  }
  .diff-line {
    display: grid;
    grid-template-columns: 20px 1fr;
    padding: 1px var(--space-3);
    white-space: pre-wrap;
    overflow-wrap: anywhere;
  }
  .diff-line[data-kind='added'] { background: var(--green-fill); color: var(--green-ink); }
  .diff-line[data-kind='removed'] { background: var(--red-fill); color: var(--red-ink); }
  .diff-sign { user-select: none; font-weight: 700; }
  .segmented {
    display: grid;
    grid-template-columns: repeat(3, 1fr);
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    overflow: hidden;
    background: var(--surface);
  }
  .segmented button {
    border: 0;
    border-radius: 0;
    border-inline-end: 1px solid var(--line);
    background: transparent;
    color: var(--muted);
    padding: var(--space-1) var(--space-2);
    font-size: var(--text-label);
  }
  .segmented button:last-child { border-inline-end: 0; }
  .segmented button.on { background: var(--selection); color: var(--action-hover); }
  .ledger-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) auto auto;
    align-items: center;
    gap: var(--space-2);
    text-align: start;
    font-size: var(--text-label);
    border-color: var(--line);
  }
  .ledger-row[aria-pressed='true'] { background: var(--selection); color: var(--action-hover); border-color: var(--action); }
  .ledger-row .pending-count { grid-column: 2 / -1; color: var(--muted); }
  .ledger-filters { align-self: start; flex-shrink: 0; }
  .mono { font-family: var(--mono); }
  .sr-only {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
  @media (max-width: 1260px) {
    .studio-tabs { gap: 2px; padding-inline: var(--space-2); }
    .studio-tab { padding: var(--space-2) var(--space-1); }
    .expand-btn { padding: 0 var(--space-1); }
  }
  @media (max-width: 640px) {
    .note-input { flex: 1 1 100%; }
  }
</style>
