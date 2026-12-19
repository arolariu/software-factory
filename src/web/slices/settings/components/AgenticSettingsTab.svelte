<script lang="ts">
  import { TOOL_WARNING_THRESHOLD } from '../../../../shared/slices/loadouts/constants.js';
  import type { InstanceSettings } from '../../../../shared/slices/settings/schemas.js';
  import { workModeLabel } from '../../runs/labels.js';
  import PaneDivider from '../../../shell/layout/PaneDivider.svelte';
  import { tabKeys } from '../../../shell/ui/keys.js';
  import DefaultLoadouts, { type LoadoutRole, type LoadoutsSummary } from '../../loadouts/DefaultLoadouts.svelte';
  import {
    DEFAULT_PHASE_PANE_WIDTH_PX,
    MAX_PHASE_PANE_WIDTH_PX,
    MIN_PHASE_PANE_WIDTH_PX,
    PHASE_CONTENT_MIN_REMAINDER_PX,
    RUN_MODELS_HELP,
    SETTINGS_PHASE_TABS,
    SETTINGS_SPLIT_MIN_WIDTH_PX,
  } from '../constants.js';
  import type { CatalogModel, PhaseTab, RunDefaults, RunModelsState } from '../types.js';

  let {
    active,
    width,
    settings,
    busy,
    runDefaultsStatus,
    runDefaultsDirty,
    savedRunDefaults,
    phase = $bindable(),
    phaseWidth = $bindable(),
    runWorkMode = $bindable(),
    plannerModel = $bindable(),
    implementerModel = $bindable(),
    reviewerModel = $bindable(),
    mergerModel = $bindable(),
    stagedModelNote,
    runModels,
    runModelsState,
    loadoutsSummary,
    onSaveRunDefaults,
    onResetRunDefaults,
    onLoadoutsSummary,
  }: {
    active: boolean;
    width: number;
    settings: InstanceSettings;
    busy: boolean;
    runDefaultsStatus: 'hidden' | 'failed' | 'ready';
    runDefaultsDirty: boolean;
    savedRunDefaults: RunDefaults | null;
    phase: PhaseTab;
    phaseWidth: number;
    runWorkMode: string;
    plannerModel: string;
    implementerModel: string;
    reviewerModel: string;
    mergerModel: string;
    stagedModelNote: string;
    runModels: CatalogModel[];
    runModelsState: RunModelsState;
    loadoutsSummary: LoadoutsSummary | null | undefined;
    onSaveRunDefaults: () => void;
    onResetRunDefaults: () => void;
    onLoadoutsSummary: (summary: LoadoutsSummary | null | undefined) => void;
  } = $props();

  const split = $derived(width >= SETTINGS_SPLIT_MIN_WIDTH_PX);
  const runModelsNote = $derived(RUN_MODELS_HELP[runModelsState]);
  const phaseModels = $derived({
    planner: plannerModel,
    implementer: implementerModel,
    reviewer: reviewerModel,
    merger: mergerModel,
  });

  function modelNameFor(id: string): string {
    return runModels.find((model) => model.id === id)?.name ?? id;
  }
  const changes = $derived.by(() => {
    const saved = savedRunDefaults;
    const rows: { label: string; before: string; after: string }[] = [];
    if (!saved) return rows;
    const runtime = (id: string) => Object.entries(workModeLabel).find(([key]) => key === id)?.[1] ?? (id || 'No default');
    if ((saved.workMode ?? '') !== runWorkMode) {
      rows.push({ label: 'Runtime', before: runtime(saved.workMode ?? ''), after: runtime(runWorkMode) });
    }
    for (const role of SETTINGS_PHASE_TABS) {
      const before = saved[`${role}Model`] ?? '', after = phaseModels[role];
      if (before !== after) rows.push({ label: role[0]!.toUpperCase() + role.slice(1),
        before: modelNameFor(before) || 'No default', after: modelNameFor(after) || 'No default' });
    }
    return rows;
  });
</script>

{#snippet runModelOptions(value: string)}
  <option value="">No default</option>
  {#each runModels as model}<option value={model.id}>{model.name}</option>{/each}
  {#if value && !runModels.some((model) => model.id === value)}
    <option {value}>{runModelsState === 'ready' ? `${value} (not available)` : value}</option>
  {/if}
{/snippet}

{#snippet byocStation(role: LoadoutRole, label: string, selectId: string, value: string, onChange: (next: string) => void)}
  {@const summary = loadoutsSummary?.roles[role]}
  <div class="station" hidden={phase !== role}>
    <div class="station-head">
      <label for={selectId}>{label}</label>
      {#if summary}
        <span class="status" data-family={summary.ready ? 'ready' : 'action'} data-numeric title={`Warn above ${TOOL_WARNING_THRESHOLD} tools`}>
          {summary.tools}/{TOOL_WARNING_THRESHOLD}
        </span>
      {/if}
    </div>
    <select id={selectId} {value} aria-describedby={runModelsNote ? 'run-models-note' : undefined}
      onchange={(event) => onChange(event.currentTarget.value)}>
      {@render runModelOptions(value)}
    </select>
    <span class="station-meta">
      {role === 'planner' ? 'Proposes the plan and acceptance checks.' : role === 'implementer'
        ? 'Implements the approved pieces.' : 'Reviews each piece against the plan.'}
    </span>
  </div>
{/snippet}

<div
  id="panel-agentic"
  class="panel"
  role="tabpanel"
  aria-labelledby="settings-tab-agentic"
  hidden={!active}
>
  <div class="phase-workspace" style:grid-template-columns={split ? `${phaseWidth}px 8px minmax(0, 1fr)` : undefined}>
    <div class="proof-tabs phase-index" role="tablist" aria-label="Run phases"
      aria-orientation={split ? 'vertical' : 'horizontal'} use:tabKeys={(index) => { phase = SETTINGS_PHASE_TABS[index]!; }}>
      {#each SETTINGS_PHASE_TABS as role}
        {@const name = role[0]!.toUpperCase() + role.slice(1)}
        <button type="button" role="tab" aria-label={name} id={`phase-${role}`} aria-selected={phase === role}
          aria-controls="phase-config" tabindex={phase === role ? 0 : -1} onclick={() => { phase = role; }}>
          <strong>{name}</strong>
          <span class="phase-meta">{runDefaultsStatus === 'ready'
            ? phaseModels[role] ? modelNameFor(phaseModels[role]) : 'No default'
            : role === 'merger' ? 'Model only' : 'BYOC loadout'}</span>
        </button>
      {/each}
    </div>
    {#if split}
      <PaneDivider storageKey="settings.phase" axis="x" label="Phase index width" value={phaseWidth} min={MIN_PHASE_PANE_WIDTH_PX}
        max={Math.min(MAX_PHASE_PANE_WIDTH_PX, width - PHASE_CONTENT_MIN_REMAINDER_PX)} initial={DEFAULT_PHASE_PANE_WIDTH_PX}
        onResize={(value) => { phaseWidth = value; }} />
    {/if}
    <div role="tabpanel" id="phase-config" aria-labelledby={`phase-${phase}`}>
      {#if settings.copilotEnabled && runDefaultsStatus !== 'hidden'}
        <div class="band run-defaults">
          {#if runDefaultsStatus === 'failed'}
            <h2 id="run-defaults-heading">Run defaults</h2>
            <p role="alert">Run defaults could not be read. Reload this page to try again.</p>
          {:else}
            <form id="run-defaults" class="crew-form" aria-labelledby="run-defaults-heading" onsubmit={(event) => { event.preventDefault(); onSaveRunDefaults(); }}>
              <div class="band-head">
                <div class="crew-head-left">
                  <h2 id="run-defaults-heading">Run defaults</h2>
                  <label class="inline-select" for="run-work-mode">
                    <span>Work mode</span>
                    <select id="run-work-mode" bind:value={runWorkMode}>
                      <option value="">No default</option>
                      <option value="github_managed">{workModeLabel.github_managed}</option>
                      <option value="factory_managed">{workModeLabel.factory_managed}</option>
                      <option value="byoc">{workModeLabel.byoc}</option>
                    </select>
                  </label>
                  {#if runDefaultsDirty}<span class="status" data-family="action">Unsaved changes</span>{/if}
                </div>
                <div class="controls">
                  <button class="primary" type="submit" disabled={busy} aria-describedby={changes.length ? 'default-changes' : undefined}>Save</button>
                </div>
              </div>
              {#if stagedModelNote}<p class="notice staged-note" role="status">{stagedModelNote}</p>{/if}
              {#if changes.length}
                <ul id="default-changes" aria-label="Changes to run defaults">
                  {#each changes as row (row.label)}
                    <li data-default-change><strong>{row.label}</strong> {row.before} → {row.after}</li>
                  {/each}
                </ul>
                {#if loadoutsSummary?.unsaved}<p class="muted">Save loadout changes separately.</p>{/if}
              {/if}
              {#if runModelsNote}<p class="muted model-note" id="run-models-note" role="status">{runModelsNote}</p>{/if}

              <div class="crew-strip">
                {@render byocStation('planner', 'Planner model', 'run-planner-model', plannerModel, (v) => { plannerModel = v; })}
                {@render byocStation('implementer', 'Implementer model', 'run-implementer-model', implementerModel, (v) => { implementerModel = v; })}
                {@render byocStation('reviewer', 'Reviewer model', 'run-reviewer-model', reviewerModel, (v) => { reviewerModel = v; })}

                <div class="station" hidden={phase !== 'merger'}>
                  <label for="run-merger-model">Merger model</label>
                  <select id="run-merger-model" bind:value={mergerModel} aria-describedby={runModelsNote ? 'run-models-note' : undefined}>
                    {@render runModelOptions(mergerModel)}
                  </select>
                  <span class="station-meta">The merger resolves conflicts. Only you can authorize a merge.</span>
                </div>
              </div>
            </form>
          {/if}
        </div>
      {:else if phase === 'merger'}
        <p class="notice">Run models are unavailable. Enable Copilot access to configure the conflict resolver.</p>
      {/if}

      <div class="band" hidden={phase === 'merger'}>
        <DefaultLoadouts activeRole={phase === 'merger' ? 'planner' : phase} onSummary={onLoadoutsSummary} />
      </div>

      <div class="band directory-band" hidden={phase === 'merger'}>
        <div class="band-head">
          <div>
            <h2>Agent capabilities</h2>
            <p class="muted desc">Manage versioned skills, plugins, and MCP servers for BYOC role loadouts. Every save keeps a version, and built-ins stay read-only.</p>
          </div>
          <div class="controls">
            <a class="control-link" href="/settings/skills">Skills{#if loadoutsSummary}<span class="count-tag" data-numeric>{loadoutsSummary.skillCount}</span>{/if}</a>
            <a class="control-link" href="/settings/mcp-servers">MCP servers{#if loadoutsSummary}<span class="count-tag" data-numeric>{loadoutsSummary.serverCount}</span>{/if}</a>
          </div>
        </div>
      </div>
      {#if runDefaultsDirty && settings.copilotEnabled && runDefaultsStatus === 'ready'}
        <div class="save-bar controls" role="group" aria-label="Unsaved default model changes">
          <strong>Unsaved default model changes</strong>
          <button type="button" disabled={busy} onclick={onResetRunDefaults}>Reset</button>
          <button type="submit" form="run-defaults" class="primary" disabled={busy} aria-describedby="default-changes">Save defaults</button>
        </div>
      {/if}
    </div>
  </div>
</div>

<style>
  #default-changes { padding: 0; margin: 0; list-style: none; overflow-wrap: anywhere; }
  [data-default-change] { padding-block: var(--space-1); border-block-start: 1px solid var(--line); }
  .panel[hidden], .band[hidden], .station[hidden] { display: none; }
  .band { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); padding: 12px 14px; border-top: 1px solid var(--line); }
  .band:first-child { border-top: 0; }
  .band-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2) var(--space-4); }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.35; }
  .desc { margin: 2px 0 0; font-size: var(--text-label); max-inline-size: 72ch; }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .save-bar {
    position: sticky; inset-block-end: 0; z-index: 1; padding: var(--space-3); justify-content: flex-end;
    border-block-start: 1px solid var(--stroke); background: var(--surface); font-size: var(--text-label);
  }
  .save-bar strong { margin-inline-end: auto; }
  .phase-workspace { display: grid; grid-template-columns: minmax(0, 1fr); }
  .phase-index { padding: var(--space-2); background: var(--canvas); align-content: start; }
  .phase-index[aria-orientation='vertical'] { flex-wrap: nowrap; }
  .phase-index button { display: grid; min-width: 0; gap: 3px; text-align: start; }
  .phase-meta { overflow-wrap: anywhere; color: var(--muted); font-size: var(--text-label); font-weight: 400; }
  .crew-form { display: grid; gap: var(--space-3); }
  .crew-head-left { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); }
  .inline-select { display: inline-flex; align-items: center; gap: 6px; color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .staged-note { border: 1px solid var(--line); border-radius: var(--radius); font-size: var(--text-label); }
  .model-note { margin: 0; font-size: var(--text-label); }
  .crew-strip {
    display: grid; grid-template-columns: minmax(0, 1fr); border: 1px solid var(--line);
    border-radius: var(--radius); background: var(--canvas); overflow: hidden;
  }
  .station { display: grid; gap: 5px; align-content: start; padding: 9px 10px; }
  .station-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }
  .station label { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .station select { inline-size: min(100%, 390px); font-size: var(--text-body); }
  .station-meta { font-size: var(--text-label); color: var(--muted); }
  .directory-band { background: var(--canvas); }
  .count-tag {
    display: inline-flex; align-items: center; padding: 0 5px; border-radius: var(--radius);
    background: var(--quiet); color: var(--muted); font-family: var(--mono); font-size: var(--text-label);
  }
  @media (max-width: 560px) {
    .phase-meta { display: none; }
    .phase-index { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .band { padding: 10px 11px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .station { transition: none; }
  }
</style>
