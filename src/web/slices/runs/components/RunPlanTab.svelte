<script lang="ts">
  import MarkdownPreview from '../../../shell/ui/MarkdownPreview.svelte';
  import PlanRevisionDiff from './PlanRevisionDiff.svelte';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import When from '../../../shell/ui/When.svelte';
  import type { RunDetail } from '../control-room-client.js';
  import {
    availableDocs,
    livePullDocText,
    revisionDiff,
    type LivePull,
    type Revision,
  } from '../model.js';

  let {
    detail,
    revisions,
    livePull,
    comparison = $bindable(),
    activeDoc = $bindable<'plan' | 'adr'>('plan'),
  }: {
    detail: RunDetail;
    revisions: readonly Revision[];
    livePull: LivePull | null;
    comparison?: number | undefined;
    activeDoc?: 'plan' | 'adr';
  } = $props();

  const run = $derived(detail.run);
</script>

<section class="sheet roomy plan-panel" aria-label="Plan revisions">
  {#if revisions.length === 0}
    <div class="state-panel">
      <p class="state-heading">No plan revision recorded yet</p>
      <p class="muted">
        {run.workMode === 'factory_managed'
          ? "The planner's proposal will appear here once the local Copilot SDK planner writes plan.md and adr.md."
          : run.workMode === 'byoc'
            ? "The planner's proposal will appear here once the BYOC runner planner writes plan.md and adr.md."
            : "The planner's proposal will appear here once Copilot opens the plan documents."}
      </p>
    </div>
  {:else}
    {#each revisions.toReversed() as rev, revIdx (rev.revision)}
      {@const older = revisions.find((r) => r.revision === rev.revision - 1)}
      <article class="revision-block">
        <div class="rev-head">
          <div>
            <h2>{`Plan v${rev.revision}`} <span class="muted">· Planner's proposal</span></h2>
            <p class="muted rev-meta">
              <When at={rev.createdAt} ago />
              {#if rev.documents}
                <span> · </span>
                <span class="mono">{rev.documents.headSha.slice(0, 7)}</span>
                <a href={rev.documents.plan} target="_blank" rel="noreferrer">plan.md</a>
                <a href={rev.documents.adr} target="_blank" rel="noreferrer">adr.md</a>
              {/if}
            </p>
          </div>
          {#if rev.decision}
            <StatusChip
              status={{
                family:
                  rev.decision === 'approve'
                    ? 'ready'
                    : rev.decision === 'reject'
                      ? 'stopped'
                      : 'waiting',
                label: rev.decision.replace('_', ' '),
              }}
            />
          {/if}
        </div>
        <p>{rev.summary}</p>
        {#if rev.feedback}
          <p class="feedback-quote"><strong>Your feedback:</strong>{` ${rev.feedback}`}</p>
        {/if}
        {#if older && revIdx === 0}
          {@const diff = revisionDiff(older, rev)}
          {@const parts = [
            ...(diff.added.length ? [`+${diff.added.length} added (${diff.added.map((p) => p.title).join(', ')})`] : []),
            ...(diff.changed.length ? [`~${diff.changed.length} updated (${diff.changed.map((p) => p.title).join(', ')})`] : []),
            ...(diff.removed.length ? [`−${diff.removed.length} removed (${diff.removed.map((p) => p.title).join(', ')})`] : []),
          ]}
          {#if parts.length > 0}
            <div class="diff-summary">
              <strong>{`Changes from v${older.revision}:`}</strong>
              <span>{parts.join(' · ')}</span>
            </div>
          {/if}
        {/if}
        {#if older}<PlanRevisionDiff {older} current={rev} bind:comparison />{/if}
        <ol class="plan-pieces">
          {#each rev.pieces as piece (piece.id)}
            <li>
              <strong>{piece.title}</strong>
              <p class="muted">{piece.scope}</p>
              {#if piece.acceptanceChecks.length > 0}
                <ul class="plain-list">
                  {#each piece.acceptanceChecks as check (check)}<li>{check}</li>{/each}
                </ul>
              {/if}
            </li>
          {/each}
        </ol>
      </article>
    {/each}
  {/if}
</section>

{#if livePull}
  {@const docTabs = availableDocs(livePull)}
  {#if docTabs.length > 0}
    <section class="sheet roomy plan-docs" aria-label="Plan documents preview">
      <div class="docs-head">
        <h2>Plan documents</h2>
        <div class="inline-actions" role="group" aria-label="Choose document">
          {#each docTabs as doc (doc)}
            <button
              type="button"
              aria-pressed={activeDoc === doc}
              onclick={() => { activeDoc = doc; }}
            >{`${doc}.md`}</button>
          {/each}
        </div>
      </div>
      <div class="md-preview">
        <MarkdownPreview outline markdown={livePullDocText(livePull, activeDoc)} />
      </div>
      {#if (activeDoc === 'plan' && livePull.documents.planTruncated) || (activeDoc === 'adr' && livePull.documents.adrTruncated)}
        <p class="pr-warn">
          Preview truncated at 64 KB.
          {#if detail.plan?.documents}
            <a
              href={activeDoc === 'adr' ? detail.plan.documents.adr : detail.plan.documents.plan}
              target="_blank"
              rel="noreferrer"
            >Open full document on GitHub</a>
          {/if}
        </p>
      {/if}
    </section>
  {/if}
{/if}

<style>
  h2 { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  .mono { font: var(--text-label)/1.4 var(--mono); }
  .inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .plain-list { margin: var(--space-1) 0 0; padding-inline-start: 1.25rem; }
  .pr-warn { margin: 0; font-size: var(--text-label); color: var(--muted); }
  .plan-panel { display: grid; }
  .revision-block { display: grid; gap: var(--space-3); padding: var(--space-4); border-block-start: 1px solid var(--line); }
  .revision-block:first-child { border-block-start: 0; }
  .rev-head { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-2); }
  .rev-meta { margin: 2px 0 0; font-size: var(--text-label); }
  .feedback-quote { margin: 0; padding: var(--space-2) var(--space-3); background: var(--quiet); border: 1px solid var(--line);
    border-radius: var(--radius); white-space: pre-wrap; word-break: normal; overflow-wrap: anywhere; }
  .diff-summary { display: flex; flex-wrap: wrap; gap: var(--space-2); padding: var(--space-2) var(--space-3); background: var(--selection); border-radius: var(--radius); font-size: var(--text-label); }
  .plan-pieces { display: grid; gap: var(--space-3); margin: 0; padding-inline-start: 1.35rem; }
  .plan-pieces p { margin: 2px 0 0; }
  .plan-docs { display: grid; grid-template-columns: minmax(0, 1fr); min-inline-size: 0; gap: var(--space-3); }
  .docs-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .md-preview { min-inline-size: 0; font-size: var(--text-body); line-height: 1.55; color: var(--ink); }
  .md-preview :global(h1), .md-preview :global(h2), .md-preview :global(h3) { margin: var(--space-3) 0 var(--space-1); font-size: var(--text-section); }
  .md-preview :global(pre) { padding: var(--space-3); border-radius: var(--radius); background: var(--quiet); overflow-x: auto; font-size: var(--text-label); }
</style>
