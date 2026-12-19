<script lang="ts">
  import { flushSync } from 'svelte';
  import type { RunnersResponseDto } from '../../../../shared/slices/runners/schemas.js';
  import type { InstanceSettings } from '../../../../shared/slices/settings/schemas.js';
  import { tabKeys } from '../../../shell/ui/keys.js';
  import type { LoadoutsSummary } from '../../loadouts/DefaultLoadouts.svelte';
  import RelaySettings from '../../runners/RelaySettings.svelte';
  import { runnerReadiness } from '../../runners/model.js';
  import {
    GATEWAY_FAMILIES,
    MANAGEMENT_TELEMETRY_COMPONENT,
    RUNTIME_LANES,
    RUNTIME_TAB_TITLES,
    SETTINGS_RUNTIME_TABS,
  } from '../constants.js';
  import type { RuntimeTab } from '../types.js';

  let {
    active,
    runtime = $bindable(),
    teamRunsMode = $bindable(),
    visualEvidenceEnabled = $bindable(),
    factoryManagedMaxConcurrent = $bindable(),
    deviceLabel = $bindable(),
    busy,
    runnersData,
    relaySettings,
    loadoutsSummary,
    onSelectConnectionsTab,
    onSaveTeamRuns,
    onRelaySaved,
    onRetryRunners,
  }: {
    active: boolean;
    runtime: RuntimeTab;
    teamRunsMode: InstanceSettings['teamRuns'];
    visualEvidenceEnabled: boolean;
    factoryManagedMaxConcurrent: number;
    deviceLabel: string;
    busy: boolean;
    runnersData: RunnersResponseDto | null | undefined;
    relaySettings: RunnersResponseDto['settings'] | undefined;
    loadoutsSummary: LoadoutsSummary | null | undefined;
    onSelectConnectionsTab: () => void;
    onSaveTeamRuns: () => void;
    onRelaySaved: (next: RunnersResponseDto['settings']) => void;
    onRetryRunners: () => void;
  } = $props();

  const plural = (count: number, word: string) => `${count} ${count === 1 ? word : `${word}s`}`;

  function revealInvalidHost() {
    flushSync(() => {
      runtime = 'factory';
    });
  }
</script>

<div
  id="panel-runtimes"
  class="panel"
  role="tabpanel"
  aria-labelledby="settings-tab-runtimes"
  hidden={!active}
>
  <div class="proof-tabs" role="tablist" aria-label="Runtime" use:tabKeys={(index) => { runtime = SETTINGS_RUNTIME_TABS[index]!; }}>
    {#each SETTINGS_RUNTIME_TABS as value}
      <button type="button" role="tab" id={`runtime-${value}`} aria-selected={runtime === value} aria-controls="runtime-config"
        tabindex={runtime === value ? 0 : -1} onclick={() => { runtime = value; }}>{RUNTIME_TAB_TITLES[value]}</button>
    {/each}
  </div>
  <div id="runtime-config" role="tabpanel" aria-labelledby={`runtime-${runtime}`}>
    <div class="band" hidden={runtime === 'byoc'}>
      {#if runtime === 'github'}
        <div class="runtime-note">
          <strong>GitHub-managed</strong>
          <span>Requires checked GitHub.com access and permission to assign Copilot. GitHub chooses the model for cloud work on the pull request.</span>
          <button type="button" class="quiet-action" onclick={onSelectConnectionsTab}>Check connections</button>
        </div>
      {:else}
        <div class="runtime-note"><strong>Factory-managed</strong><span>Local Copilot SDK sessions run on this host with file and shell access. Use trusted repositories only.</span></div>
      {/if}
      <form class="team-runs" onsubmit={(event) => { event.preventDefault(); onSaveTeamRuns(); }}>
        <div class="band-head">
          <div>
            <h2>Team runs</h2>
            <p class="muted desc">Choose which run modes to allow for issues in connected GitHub repositories.</p>
          </div>
          <button class="primary" type="submit" disabled={busy}>Save team runs</button>
        </div>

        <div class="device-row" hidden={runtime !== 'factory'}>
          <label class="field-pair" for="device-label">
            <span>Device name</span>
            <input id="device-label" type="text" bind:value={deviceLabel} maxlength="64" required oninvalid={revealInvalidHost} />
          </label>
          <label class="field-pair" for="factory-max-concurrent">
            <span>Max concurrent local sessions (1–8)</span>
            <input
              id="factory-max-concurrent"
              type="number"
              min="1"
              max="8"
              step="1"
              bind:value={factoryManagedMaxConcurrent}
              oninvalid={revealInvalidHost}
              aria-describedby="factory-max-concurrent-hint"
              required
            />
          </label>
        </div>
        <p class="hint" id="factory-max-concurrent-hint" hidden={runtime !== 'factory'}>
          Instance-wide limit for parallel Factory-managed Copilot SDK sessions on this host (each run uses at most 1 active session; extra turns wait in a FIFO queue).
        </p>

        <fieldset class="lanes-group">
          <legend>Team runs</legend>
          <div class="lanes">
            {#each RUNTIME_LANES as lane (lane.value)}
              <label class="lane" class:selected={teamRunsMode === lane.value}>
                <span class="lane-head">
                  <span class="lane-title">
                    <input type="radio" name="team-runs-mode" value={lane.value} bind:group={teamRunsMode} />
                    <strong>{lane.title}</strong>
                  </span>
                  <span class="status" data-family={teamRunsMode === lane.value ? lane.family : 'waiting'}>
                    {teamRunsMode === lane.value ? 'Selected' : lane.badge}
                  </span>
                </span>
                <span class="lane-desc">{lane.summary}</span>
                <span class="lane-tracks" aria-hidden="true">
                  <span class="track-pill" class:lit={lane.github}>GitHub cloud</span>
                  <span class="track-pill" class:lit={lane.factory}>Factory host</span>
                  <span class="track-pill" class:lit={lane.byoc}>BYOC runner</span>
                </span>
              </label>
            {/each}
          </div>
        </fieldset>

        <div class="evidence-row" class:enabled={visualEvidenceEnabled}>
          <div class="evidence-control">
            <label class="checkbox">
              <input type="checkbox" bind:checked={visualEvidenceEnabled} aria-describedby="visual-evidence-hint" />
              <span>Require before/after visual evidence for frontend runs</span>
            </label>
            <p class="hint" id="visual-evidence-hint">
              When off, the factory skips screenshot checks and requests, including screenshot prompts in issue drafts.
            </p>
          </div>
          <div class="filmstrip" aria-hidden="true">
            <span class="frame" class:active={visualEvidenceEnabled}>Before</span>
            <svg class="arrow-icon" viewBox="0 0 24 24"><path d="M5 12h14m-5-5 5 5-5 5" /></svg>
            <span class="frame after" class:active={visualEvidenceEnabled}>After</span>
            <span class="status" data-family={visualEvidenceEnabled ? 'ready' : 'waiting'}>
              {visualEvidenceEnabled ? 'Required' : 'Skipped'}
            </span>
          </div>
        </div>
      </form>
    </div>

    <div class="band" hidden={runtime !== 'byoc'}>
      <div class="band-head">
        <div>
          <h2>BYOC Setup</h2>
          <p class="muted desc">Pair compute you control over iroh QUIC to run isolated BYOC container sessions with pinned skills, plugins, and remote HTTPS MCP tools.</p>
        </div>
        <a class="control-link" href="/settings/runners">Manage runners</a>
      </div>
      {#if relaySettings}
        <RelaySettings settings={relaySettings} component={MANAGEMENT_TELEMETRY_COMPONENT} stale={!runnersData} onSaved={onRelaySaved} />
      {/if}
      <div class="runner-ledger">
        <div class="runner-head">
          <div class="runner-head-meta">
            <strong>iroh QUIC gateway</strong>
            {#if runnersData && relaySettings}
              <span class="status" data-family={GATEWAY_FAMILIES[runnersData.gateway.state]}>
                {runnersData.gateway.state}
              </span>
              <span class="muted" data-numeric>
                {`${plural(runnersData.runners.length, 'runner')} paired · session limit ${relaySettings.accountSessionLimit}`}
              </span>
            {:else if runnersData === null}
              <span class="muted">Runner status unavailable</span>
              <button type="button" onclick={onRetryRunners}>Retry BYOC setup</button>
            {:else}
              <span role="status" class="muted">Loading BYOC setup…</span>
            {/if}
          </div>
        </div>
        {#if runnersData && runnersData.runners.length > 0}
          <ul class="runner-list">
            {#each runnersData.runners as runner (runner.id)}
              {@const readiness = runnerReadiness(runner)}
              <li class="runner-item">
                <span class="runner-name">
                  <strong>{runner.name}</strong>
                  {#if runner.isDefault}<span class="chip">Default</span>{/if}
                  <span class="muted provenance">{`${runner.platform}/${runner.arch}`}</span>
                </span>
                <span class="runner-state">
                  <span class="muted">{readiness.label}: {readiness.next}</span>
                  <span class="muted" data-numeric>{`${runner.runningSessions}/${runner.capacity} sessions`}</span>
                  <span class="status" data-family={runner.online ? 'ready' : runner.state === 'needs_copilot' ? 'action' : 'waiting'}>
                    {runner.online ? 'Online' : runner.state === 'needs_copilot' ? 'Needs Copilot' : 'Offline'}
                  </span>
                </span>
              </li>
            {/each}
          </ul>
        {:else}
          <div class="runner-empty">
            <span class="muted">No runners paired yet. Pair a Rust runner on your machine or VM from the Runners page to start BYOC runs.</span>
          </div>
        {/if}
      </div>
    </div>
  </div>

  <div class="band directory-band">
    <div class="band-head">
      <span class="muted dir-label">Factory capabilities &amp; compute</span>
      <div class="controls">
        <a class="control-link" href="/settings/skills">Skills{#if loadoutsSummary}<span class="count-tag" data-numeric>{loadoutsSummary.skillCount}</span>{/if}</a>
        <a class="control-link" href="/settings/mcp-servers">MCP servers{#if loadoutsSummary}<span class="count-tag" data-numeric>{loadoutsSummary.serverCount}</span>{/if}</a>
        <a class="control-link" href="/settings/runners">Runners{#if runnersData}<span class="count-tag" data-numeric>{runnersData.runners.length}</span>{/if}</a>
      </div>
    </div>
  </div>
</div>

<style>
  .panel[hidden], .band[hidden], .device-row[hidden] { display: none; }
  .band { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); padding: 12px 14px; border-top: 1px solid var(--line); }
  .band:first-child { border-top: 0; }
  .band-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2) var(--space-4); }
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.35; }
  .desc { margin: 2px 0 0; font-size: var(--text-label); max-inline-size: 72ch; }
  .controls { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .provenance { font-family: var(--mono); font-size: var(--text-label); }
  .runtime-note { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-3); padding: var(--space-3); background: var(--canvas); }
  .runtime-note span { flex: 1 1 270px; color: var(--muted); }
  .team-runs { display: grid; gap: var(--space-3); }
  .device-row { display: flex; flex-wrap: wrap; align-items: end; gap: var(--space-3); }
  .field-pair { display: grid; gap: 3px; flex: 0 1 18rem; color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .field-pair input { inline-size: 100%; }
  .lanes-group { display: grid; gap: var(--space-2); margin: 0; padding: 0; border: 0; min-inline-size: 0; }
  .lanes-group > legend { padding: 0; color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  .lanes { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-2); }
  .lane {
    display: flex; flex-direction: column; align-items: stretch; gap: 5px; min-height: 0; padding: 9px 11px;
    border: 1px solid var(--line); border-radius: var(--radius); background: var(--canvas); color: var(--ink);
    text-align: start; font-weight: 400; cursor: pointer; transition: border-color var(--motion), background-color var(--motion);
  }
  .lane:hover { border-color: var(--stroke); background: var(--quiet); }
  .lane.selected { border-color: var(--action); background: var(--selection); }
  .lane-head { display: flex; align-items: flex-start; justify-content: space-between; gap: 6px; }
  .lane-title { display: inline-flex; align-items: flex-start; gap: 6px; }
  .lane-title input { flex: none; inline-size: 15px; block-size: 15px; min-height: auto; margin: 2px 0 0; accent-color: var(--action); }
  .lane-head strong { line-height: 1.3; }
  .lane-head .status { flex: none; white-space: nowrap; }
  .lane-desc { font-size: var(--text-label); color: var(--muted); padding-inline-start: 21px; }
  .lane-tracks { display: flex; flex-wrap: wrap; gap: 5px; margin-top: auto; padding-top: 2px; padding-inline-start: 21px; }
  .track-pill { padding: 1px 6px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); color: var(--muted); font: var(--text-label)/1.3 var(--mono); }
  .track-pill.lit { border-color: var(--action); background: var(--action); color: var(--surface); }
  .evidence-row {
    display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3);
    padding: 9px 11px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--canvas);
    transition: border-color var(--motion), background-color var(--motion);
  }
  .evidence-row.enabled { border-color: color-mix(in srgb, var(--action) 55%, var(--line)); background: var(--surface); }
  .evidence-control { display: grid; gap: 3px; flex: 1 1 20rem; }
  .checkbox { display: inline-flex; align-items: center; gap: 8px; color: var(--ink); font-weight: 600; cursor: pointer; }
  .checkbox input { inline-size: 15px; block-size: 15px; min-height: auto; margin: 0; accent-color: var(--action); }
  .hint { margin: 0; padding-inline-start: 23px; font-size: var(--text-label); color: var(--muted); }
  .filmstrip { display: inline-flex; align-items: center; gap: 6px; }
  .frame { display: grid; place-items: center; inline-size: 56px; block-size: 34px; border: 1px dashed var(--stroke); border-radius: var(--radius); background: var(--surface); color: var(--muted); font: var(--text-label)/1 var(--mono); }
  .frame.active { border-style: solid; border-color: var(--stroke); color: var(--ink); }
  .frame.after.active { border-color: var(--action); background: var(--selection); color: var(--action-hover); font-weight: 700; }
  .arrow-icon { inline-size: 14px; block-size: 14px; fill: none; stroke: var(--muted); stroke-width: 1.75; stroke-linecap: round; stroke-linejoin: round; }
  .runner-ledger { border: 1px solid var(--line); border-radius: var(--radius); overflow: hidden; background: var(--surface); }
  .runner-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 11px; background: var(--quiet); border-bottom: 1px solid var(--line); font-size: var(--text-label); }
  .runner-head-meta { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .runner-list { margin: 0; padding: 0; list-style: none; }
  .runner-item { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: 8px; padding: 7px 11px; border-top: 1px solid var(--line); font-size: var(--text-label); }
  .runner-item:first-child { border-top: 0; }
  .runner-name, .runner-state { display: inline-flex; flex-wrap: wrap; align-items: center; gap: 6px; }
  .runner-empty { padding: 9px 11px; font-size: var(--text-label); }
  .directory-band { background: var(--canvas); }
  .dir-label { font-size: var(--text-label); font-weight: 600; }
  .count-tag { display: inline-flex; align-items: center; padding: 0 5px; border-radius: var(--radius); background: var(--quiet); color: var(--muted); font-family: var(--mono); font-size: var(--text-label); }
  @media (max-width: 860px) { .lanes { grid-template-columns: 1fr; } }
  @media (max-width: 560px) {
    .field-pair { flex: 1 1 100%; }
    .band { padding: 10px 11px; }
  }
  @media (prefers-reduced-motion: reduce) { .lane, .evidence-row { transition: none; } }
</style>
