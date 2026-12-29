<script lang="ts">
  import { pieceStatus } from '../../../shell/ui/status-families.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import When from '../../../shell/ui/When.svelte';
  import SourceObservation, { refreshProblems } from '../../repo-connectors/SourceObservation.svelte';
  import type { RunDetailDto } from '../../../../shared/slices/runs/schemas.js';
  import {
    checkBadgeFamily,
    groupPullChecks,
    liveChecksText,
    type LivePull,
    type TabId,
  } from '../model.js';

  const {
    uid,
    detail,
    livePull,
    showScopeSummary,
    onSelectTab,
    onSelectPiece,
  }: {
    uid: string;
    detail: RunDetailDto;
    livePull: LivePull | null;
    showScopeSummary: boolean;
    onSelectTab: (tab: TabId) => void;
    onSelectPiece: (pieceId: string) => void;
  } = $props();
</script>

{#if showScopeSummary}
  <section class="sheet" aria-label="Scope and delivery">
    <div class="card-head">
      <h2>Scope and delivery</h2>
      <button class="quiet-action" type="button" onclick={() => onSelectTab('plan')}>Review plan</button>
    </div>
    <div class="scope-summary">
      <p>{detail.plan?.summary || 'No plan summary available yet.'}</p>
      {#if detail.planningBase && !detail.localGit}
        {@const base = detail.planningBase}
        {@const cloud = detail.run.workMode === 'github_managed'}
        <section class="source" aria-label="Planning source">
          <div class="source-line">
            <strong>Planning source</strong>
            {#if base.quality === 'unverified'}
              <StatusChip status={{ family: 'unknown', label: 'Unverified' }} />
              <code>{base.branch}</code>
            {:else}
              <span>{base.quality === 'fresh' ? 'Fresh at launch' : 'Stale at launch'}</span>
            {/if}
          </div>
          {#if base.quality !== 'unverified'}
            <div class="source-line">
              {cloud ? (base.source === 'cache' ? 'Local copy at assignment' : 'GitHub branch at assignment') : 'Factory checkout'}
              <SourceObservation source={base} />
            </div>
          {/if}
          {#if base.reason}
            <span>{base.quality === 'fresh' ? 'Local copy refresh failed.' : 'Refresh failed.'} {refreshProblems[base.reason]}</span>
          {/if}
          {#if cloud}
            {#if base.pullBase}
              <div class="source-line">
                GitHub PR base tip <SourceObservation source={base.pullBase} label="Observed" />
                {#if base.sha && (base.sha !== base.pullBase.sha || base.branch !== base.pullBase.branch)}
                  <span>Differs from the launch observation.</span>
                {/if}
              </div>
            {/if}
            <span class="muted">The cloud agent's starting commit is unknown.</span>
          {/if}
        </section>
      {/if}
      {#each detail.pieces as piece (piece.id)}
        <div class="piece-line">
          <span class="mono muted">{piece.ordinal}</span>
          <button class="quiet-action" type="button" onclick={() => onSelectPiece(piece.id)}>{piece.title}</button>
          <StatusChip status={pieceStatus(piece)} />
        </div>
      {/each}
    </div>
  </section>
{/if}

{#if livePull && livePull.checks.items.length > 0}
  {@const groupedChecks = groupPullChecks(livePull.checks.items)}
  <section class="sheet" aria-label="Pull request checks">
    <div class="card-head">
      <h2>{`Pull request checks (${liveChecksText(livePull.checks, 'passed')})`}</h2>
      <span class="mono muted">{`${livePull.headRef} · ${livePull.headSha.slice(0, 7)}`}</span>
    </div>
    <ul class="checks-list" data-numeric>
      {#each groupedChecks as check, idx (`${check.name}:${idx}`)}
        <li>
          <span class="check-name">
            {check.name}
            {#if check.count > 1}<span class="check-repeat muted">{`×${check.count}`}</span>{/if}
          </span>
          <StatusChip status={{ family: checkBadgeFamily(check.status, check.conclusion), label: check.conclusion ?? check.status }} />
          {#if check.url}<a href={check.url} target="_blank" rel="noreferrer">Details</a>{/if}
        </li>
      {/each}
    </ul>
  </section>
{/if}

{#if detail.activity.length > 0}
  <section class="sheet latest-activity" aria-labelledby={`${uid}-latest`}>
    <div class="card-head">
      <h2 id={`${uid}-latest`}>Latest activity</h2>
      <button type="button" class="quiet-action" onclick={() => onSelectTab('activity')}>All activity →</button>
    </div>
    <ul class="activity-list" data-numeric>
      {#each detail.activity.slice(0, 5) as entry, idx (`${entry.at}:${idx}`)}
        <li>
          <span class="mono time-col"><When at={entry.at} /></span>
          <span class="kind-col muted">{entry.pieceId ? `${entry.kind} · ${entry.pieceId}` : entry.kind}</span>
          <span>{entry.label}</span>
        </li>
      {/each}
    </ul>
  </section>
{/if}

<style>
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .mono { font: var(--text-label)/1.4 var(--mono); }
  .scope-summary { padding: var(--space-4); }
  .scope-summary p { font-size: var(--text-roomy); margin: 0 0 var(--space-4); max-inline-size: 72ch; }
  .source { display: grid; gap: var(--space-1); border-block-start: 1px solid var(--line); padding-block: var(--space-2); font-size: var(--text-label); }
  .source-line { display: flex; flex-wrap: wrap; align-items: baseline; gap: var(--space-1) var(--space-2); }
  .piece-line { display: grid; grid-template-columns: 24px minmax(0, 1fr) auto; align-items: center; border-top: 1px solid var(--line); }
  .piece-line button { justify-content: start; text-align: start; }
  .card-head {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    padding: var(--space-3) var(--space-4);
    border-block-end: 1px solid var(--line);
  }
  .check-repeat { margin-inline-start: 6px; font-weight: 500; font-size: var(--text-label); }
  .checks-list { margin: 0; padding: 0; list-style: none; }
  .checks-list li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: 7px var(--space-4);
    border-block-start: 1px solid var(--line);
    font-size: var(--text-label);
  }
  .checks-list li:first-child { border-block-start: 0; }
  .check-name { font-weight: 600; color: var(--ink); flex: 1 1 180px; }
  .activity-list { margin: 0; padding: 0; list-style: none; }
  .activity-list li {
    display: grid;
    grid-template-columns: 74px 140px minmax(0, 1fr);
    gap: var(--space-3);
    padding: 7px var(--space-4);
    border-block-start: 1px solid var(--line);
    font-size: var(--text-body);
  }
  .activity-list li:first-child { border-block-start: 0; }
  .time-col { color: var(--muted); }
  .kind-col { font-size: var(--text-label); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  @media (max-width: 900px) {
    .activity-list li { grid-template-columns: 74px minmax(0, 1fr); }
    .kind-col { grid-column: 2; }
  }
</style>
