<script lang="ts">
  import { agentStatus } from '../../../shell/ui/status-families.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import When from '../../../shell/ui/When.svelte';
  import type { RunDetail } from '../control-room-client.js';
  import { failureCategoryText, formatDurationMs, passKindText } from '../labels.js';

  let {
    workMode,
    sortedSessions,
    expandedSessionId = $bindable<string | null>(null),
    onInspectSession,
  }: {
    workMode: string;
    sortedSessions: RunDetail['sessions'];
    expandedSessionId?: string | null;
    onInspectSession: (sessionRowId: string) => void;
  } = $props();

  const fmt = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 });
</script>

<section class="sheet" aria-label="Copilot sessions">
  {#if sortedSessions.length === 0}
    <div class="state-panel"><p class="muted">No Copilot sessions recorded for this run yet.</p></div>
  {:else}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="table-wrap compact-list" tabindex="0" role="region" aria-label="Sessions table">
      <table class="data-table" data-numeric>
        <thead>
          <tr>
            <th scope="col">Role</th>
            <th scope="col">Piece</th>
            <th scope="col">Model</th>
            <th scope="col">State</th>
            <th scope="col">Observed</th>
            <th scope="col">Credits</th>
            <th scope="col">Session</th>
          </tr>
        </thead>
        <tbody>
          {#each sortedSessions as s (s.id)}
            {@const local = s.local}
            {@const isExpanded = expandedSessionId === s.id}
            <tr id={`session-${s.id}`}>
              <td>
                <span class="cap">{s.role}</span>
                {#if local}
                  <div class="muted session-sub session-sub-row">
                    <span>{passKindText(local.passKind)}</span>
                    {#if local.agentName}
                      <span class="chip mono">{local.agentName}</span>
                    {/if}
                  </div>
                {/if}
              </td>
              <td class="mono">{s.pieceId ?? '—'}</td>
              <td>{s.model}</td>
              <td>
                <StatusChip status={agentStatus(s.state)} />
                {#if local?.failureCategory}
                  <div class="session-fail-tag">{failureCategoryText(local.failureCategory)}</div>
                {/if}
              </td>
              <td class="muted">
                {#if s.observedAt}<When at={s.observedAt} ago />{:else}—{/if}
                {#if local && local.durationMs !== null}
                  <div class="mono session-sub">{formatDurationMs(local.durationMs)}</div>
                {/if}
              </td>
              <td>{s.usage?.aiCredits !== undefined && s.usage.aiCredits !== null ? fmt.format(s.usage.aiCredits) : '—'}</td>
              <td>
                {#if s.url}
                  <div class="session-actions">
                    <a href={s.url} target="_blank" rel="noreferrer">Open task</a>
                    <button type="button" class="text-btn" onclick={() => onInspectSession(s.id)}>
                      Inspect activity
                    </button>
                  </div>
                {:else if local}
                  <div class="session-actions">
                    <button
                      type="button"
                      class="text-btn"
                      aria-expanded={isExpanded}
                      onclick={() => { expandedSessionId = isExpanded ? null : s.id; }}
                    >
                      {isExpanded ? 'Hide details' : 'Details'}
                    </button>
                    <button type="button" class="text-btn" onclick={() => onInspectSession(s.id)}>
                      Inspect activity
                    </button>
                  </div>
                {:else if workMode === 'factory_managed'}
                  <div class="session-actions">
                    <span class="chip">Local SDK</span>
                    <button type="button" class="text-btn" onclick={() => onInspectSession(s.id)}>
                      Inspect activity
                    </button>
                  </div>
                {:else if workMode === 'byoc'}
                  <div class="session-actions">
                    <span class="chip">BYOC runner</span>
                    <button type="button" class="text-btn" onclick={() => onInspectSession(s.id)}>
                      Inspect activity
                    </button>
                  </div>
                {:else}
                  <button type="button" class="text-btn" onclick={() => onInspectSession(s.id)}>
                    Inspect activity
                  </button>
                {/if}
              </td>
            </tr>
            {#if local && isExpanded}
              <tr class="session-detail-row">
                <td colspan="7">
                  <div class="session-detail-card">
                    <dl class="session-kv">
                      <div><dt>Pass</dt><dd>{passKindText(local.passKind)}</dd></div>
                      {#if local.agentName}
                        <div>
                          <dt>Agent</dt>
                          <dd class="mono">{local.agentPackage ? `${local.agentName} (${local.agentPackage})` : local.agentName}</dd>
                        </div>
                      {/if}
                      {#if local.agentSkills.length > 0}
                        <div>
                          <dt>Skills</dt>
                          <dd class="mono">{local.agentSkills.join(', ')}</dd>
                        </div>
                      {/if}
                      {#if local.agentScripts.length > 0}
                        <div>
                          <dt>Scripts</dt>
                          <dd class="mono">{local.agentScripts.join(', ')}</dd>
                        </div>
                      {/if}
                      <div><dt>Duration</dt><dd class="mono">{formatDurationMs(local.durationMs)}</dd></div>
                      <div>
                        <dt>Tools</dt>
                        <dd class="mono">{`${local.toolCallCount} calls · ${local.failedToolCount} failed`}</dd>
                      </div>
                      <div><dt>Retries</dt><dd class="mono">{local.retryCount}</dd></div>
                      {#if local.exitCode !== null || local.exitSignal !== null}
                        <div>
                          <dt>Process exit</dt>
                          <dd class="mono">{[local.exitCode !== null ? `code ${local.exitCode}` : null, local.exitSignal].filter(Boolean).join(' · ')}</dd>
                        </div>
                      {/if}
                    </dl>
                    {#if local.promptSummary}
                      <p class="session-block"><strong>Prompt:</strong> {local.promptSummary}</p>
                    {/if}
                    {#if local.errorNote || local.errorDetail}
                      <div class="session-error-box">
                        {#if local.errorNote}
                          <p class="session-error-title">
                            {local.failureCategory ? `${failureCategoryText(local.failureCategory)}: ` : ''}{local.errorNote}
                          </p>
                        {/if}
                        {#if local.errorDetail}
                          <pre class="session-error-detail">{local.errorDetail}</pre>
                        {/if}
                      </div>
                    {/if}
                    {#if local.lastOutputExcerpt}
                      <p class="session-block muted"><strong>Last output:</strong> {local.lastOutputExcerpt}</p>
                    {/if}
                    {#if local.statusHistory.length > 0}
                      <ol class="status-timeline">
                        {#each local.statusHistory as step, idx (`${step.at}:${idx}`)}
                          <li>
                            <span class="mono"><When at={step.at} /></span>
                            <strong>{step.status}</strong>
                            {#if step.note}<span class="muted">{step.note}</span>{/if}
                          </li>
                        {/each}
                      </ol>
                    {/if}
                  </div>
                </td>
              </tr>
            {/if}
          {/each}
        </tbody>
      </table>
    </div>
  {/if}
</section>

<style>
  .mono { font: var(--text-label)/1.4 var(--mono); }
  .cap { text-transform: capitalize; }
  .table-wrap { overflow-x: auto; }
  .data-table { inline-size: 100%; border-collapse: collapse; text-align: left; }
  .data-table th, .data-table td { padding: 7px var(--space-2); border-block-start: 1px solid var(--line); vertical-align: middle; }
  .data-table thead th { border-block-start: 0; background: var(--quiet); color: var(--muted); font-size: var(--text-label); font-weight: 650; white-space: nowrap; }
  .session-sub { font-size: var(--text-label); margin-block-start: 2px; }
  .session-sub-row { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); }
  .session-fail-tag { font-size: var(--text-label); color: var(--red-ink); font-weight: 600; margin-block-start: 2px; }
  .session-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: center; }
  .text-btn { padding: 2px 6px; font-size: var(--text-label); border: 1px solid var(--stroke); border-radius: var(--radius); background: var(--surface); color: var(--ink); cursor: pointer; }
  .session-detail-row td { padding: 0; background: var(--quiet); }
  .session-detail-card { display: grid; gap: var(--space-3); padding: var(--space-3) var(--space-4); }
  .session-kv { display: flex; flex-wrap: wrap; gap: var(--space-2) var(--space-4); margin: 0; }
  .session-kv > div { display: grid; gap: 2px; }
  .session-kv dt { font-size: var(--text-label); color: var(--muted); }
  .session-kv dd { margin: 0; font-weight: 600; }
  .session-block { margin: 0; font-size: var(--text-body); }
  .session-error-box { display: grid; gap: var(--space-1); padding: var(--space-2) var(--space-3); border-radius: var(--radius); background: color-mix(in srgb, var(--red-fill) 40%, var(--surface)); border: 1px solid color-mix(in srgb, var(--red-ink) 35%, var(--line)); }
  .session-error-title { margin: 0; color: var(--red-ink); font-weight: 600; }
  .session-error-detail { margin: 0; padding: var(--space-2); background: var(--surface); border-radius: var(--radius); white-space: pre-wrap; word-break: break-word; font-size: var(--text-label); }
  .status-timeline { margin: 0; padding: 0; list-style: none; display: grid; gap: 4px; font-size: var(--text-label); }
  .status-timeline li { display: flex; flex-wrap: wrap; gap: var(--space-2); align-items: baseline; }
</style>
