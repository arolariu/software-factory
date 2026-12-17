<script lang="ts">
  import type { IssueDetailDto } from '../../../../shared/slices/issues/schemas.js';
  import { reasonText } from '../../runs/labels.js';
  import RunLaunch from '../../runs/components/RunLaunch.svelte';
  import { useShell } from '../../../shell/context.js';
  import { icons } from '../../../shell/ui/icons.js';
  import CopyButton from '../../../shell/ui/CopyButton.svelte';
  import { sanitizeHtml } from '../../../shell/ui/markdown.js';
  import MarkdownPreview from '../../../shell/ui/MarkdownPreview.svelte';
  import When from '../../../shell/ui/When.svelte';
  import { RECENT_COMMENTS_DISPLAY_LIMIT } from '../constants.js';
  import type { ScopedIssue } from '../types.js';

  interface Props {
    uid: string;
    rowKey: string;
    entry: ScopedIssue;
    detail: IssueDetailDto | null;
    detailLoading: boolean;
    detailError: string;
    startedRunId: string | null;
    hasPendingStart: boolean;
    lifetime: AbortSignal;
    remember: (link: HTMLAnchorElement, control?: string) => { destroy: () => void };
    onRunStarted: (runId: string) => void;
  }

  let {
    uid,
    rowKey,
    entry,
    detail,
    detailLoading,
    detailError,
    startedRunId,
    hasPendingStart,
    lifetime,
    remember,
    onRunStarted,
  }: Props = $props();

  const shell = useShell();
  const issue = $derived(entry.item);
</script>

<div class="detail-panel roomy" id={`${uid}-detail-${rowKey}`}>
  <div class="detail-bar">
    <CopyButton quiet text={`#${issue.key}`} label="Copy reference" />
    <CopyButton quiet text={issue.url} label="Copy issue link" />
    <strong>Run configuration</strong>
    <a class="control-link" href={issue.url} target="_blank" rel="noreferrer">
      <span>{`Open on ${entry.connection.provider === 'github' ? 'GitHub' : 'Azure DevOps'}`}</span>
      <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
    </a>
    {#if startedRunId}
      <a class="primary" use:remember={`detail:${rowKey}`} href={`/runs/${encodeURIComponent(startedRunId)}`}>Open started run</a>
    {:else if issue.run}
      <a class="primary" use:remember={`detail:${rowKey}`} href={`/runs/${encodeURIComponent(issue.run.runId)}`}>Open run</a>
    {:else if issue.state === 'open' && issue.run === null && !hasPendingStart}
      <RunLaunch
        connectionId={entry.connection.id}
        {issue}
        {lifetime}
        onStarted={(runId) => { onRunStarted(runId); shell.refreshSummary?.(); }}
        onAccessLost={() => false}
      />
    {:else if !issue.launch.available}
      <span class="muted">{reasonText(issue.launch.reasonCode)}</span>
    {/if}
  </div>

  <section class="description" aria-label="Issue details">
    <div class="byline"><strong>Description</strong><span class="muted">{issue.author?.displayName ?? 'Unknown author'}</span></div>
    {#if detailLoading}
      <p class="muted">Loading issue details…</p>
    {:else if detailError}
      <p class="muted">{detailError}</p>
    {:else if detail}
      {#if detail.description.content.trim()}
        {#if detail.description.format === 'text'}
          <p class="pre-body">{detail.description.content}</p>
        {:else if detail.description.format === 'markdown'}
          <div class="md-body"><MarkdownPreview markdown={detail.description.content} /></div>
        {:else}
          <div class="md-body">{@html sanitizeHtml(detail.description.content)}</div>
        {/if}
      {:else}
        <p class="muted">No description provided.</p>
      {/if}
      {#if detail.comments.items.length > 0}
        <div class="comments-block">
          <strong>{`Recent comments (${Math.min(RECENT_COMMENTS_DISPLAY_LIMIT, detail.comments.items.length)}${detail.comments.nextCursor || detail.comments.items.length > RECENT_COMMENTS_DISPLAY_LIMIT ? '+' : ''})`}</strong>
          <ul class="comments-list">
            {#each detail.comments.items.slice(0, RECENT_COMMENTS_DISPLAY_LIMIT) as comment (comment.id)}
              <li>
                <span class="comment-meta">
                  <strong>{comment.author?.displayName ?? 'Unknown'}</strong>
                  <span class="muted"><When at={comment.createdAt} ago /></span>
                </span>
                <p class="comment-text">{comment.body.content}</p>
              </li>
            {/each}
          </ul>
        </div>
      {:else}
        <p class="muted">No recent comments.</p>
      {/if}
    {/if}
  </section>
</div>

<style>
  .detail-panel { display: grid; grid-template-columns: minmax(0, 1fr) minmax(290px, 34%); align-items: start; }
  .detail-bar { grid-area: 1 / 2; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); background: var(--canvas); padding: var(--space-4); min-width: 0; }
  .detail-bar strong { flex-basis: 100%; }
  .description { min-inline-size: 0; padding: var(--space-4) var(--space-5); display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); }
  .byline { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-3); }
  .byline span { font-size: var(--text-label); }
  .md-body { overflow: auto; }
  .ext-icon { inline-size: 13px; block-size: 13px; }
  .pre-body { margin: 0; white-space: pre-wrap; }
  .md-body :global(p) { margin: 0 0 var(--space-2); }
  .md-body :global(p:last-child) { margin-block-end: 0; }
  .comments-block { display: grid; gap: var(--space-2); padding-block-start: var(--space-3); border-block-start: 1px solid var(--line); }
  .comments-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  .comments-list li { display: grid; gap: 2px; padding-block: var(--space-2); }
  .comments-list li + li { border-block-start: 1px solid var(--line); }
  .comment-meta { display: flex; gap: var(--space-2); font-size: var(--text-label); }
  .comment-text { margin: 0; white-space: pre-wrap; }
  @container (max-width: 719px) {
    .detail-panel { grid-template-columns: minmax(0, 1fr); }
    .detail-bar { grid-area: 2 / 1; }
  }
</style>
