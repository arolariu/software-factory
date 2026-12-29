<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import type { IssueDetailDto } from '../../../../shared/slices/issues/schemas.js';
  import { ISSUE_BODY_MAX_LENGTH } from '../../../../shared/slices/issues/constants.js';
  import { accessProblem, problemCode } from '../../../shell/http/client.js';
  import { changeLocalIssue } from '../api.js';
  import { issueLaunchText } from '../../runs/labels.js';
  import type { RunLaunchControl } from '../../runs/types.js';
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
    comment?: string;
    entry: ScopedIssue;
    detail: IssueDetailDto | null;
    detailLoading: boolean;
    detailError: string;
    pageFailed: boolean;
    onRead: (cursor?: string) => Promise<void>;
    startedRunId: string | null;
    launch: RunLaunchControl | null;
    startRefusal: string | undefined;
    lifetime: AbortSignal;
    remember: (link: HTMLAnchorElement, control?: string) => { destroy: () => void };
    onSignedOut: () => void;
    onLocalChange: (entry: ScopedIssue, detail: IssueDetailDto, revision: string) => void;
  }

  let {
    uid,
    rowKey,
    comment = $bindable(''),
    entry,
    detail,
    detailLoading,
    detailError,
    pageFailed,
    onRead,
    startedRunId,
    launch,
    startRefusal,
    lifetime,
    remember,
    onSignedOut,
    onLocalChange,
  }: Props = $props();

  const shell = useShell();
  const issue = $derived(entry.item);
  const local = $derived(entry.connection.provider === 'local_git');
  let confirming = $state<{ revision: string; state: string }>();
  let busy = $state(false);
  let problem = $state('');
  let conflicted = $state(false);
  let visible = $state(RECENT_COMMENTS_DISPLAY_LIMIT);
  const panel = new AbortController();
  onDestroy(() => panel.abort());
  let pending: { revision: string; body: string | null; id: string } | undefined;
  $effect(() => shell.guardLeave?.(() => busy || !!comment.trim()));

  async function refresh() {
    await onRead();
    await tick();
    if (detailError || panel.signal.aborted) return;
    visible = RECENT_COMMENTS_DISPLAY_LIMIT;
    conflicted = false;
    confirming = undefined;
    pending = undefined;
    problem = '';
  }

  async function earlier() {
    if (!detail || detailLoading) return;
    if (visible >= detail.comments.items.length && detail.comments.nextCursor) {
      await onRead(detail.comments.nextCursor);
      await tick();
    }
    if (!pageFailed) visible += RECENT_COMMENTS_DISPLAY_LIMIT;
  }

  function canSubmit(body: string | null, revision: string, state: string) {
    if (busy || detailLoading || conflicted) return false;
    if (body !== null) return local && state === 'open' && !!body;
    return confirming?.revision === revision && confirming.state === state;
  }

  async function change(body: string | null) {
    const revision = detail?.issue.revision;
    if (!detail || !revision || !canSubmit(body, revision, detail.issue.state)) return;
    if (pending?.revision !== revision || pending.body !== body) pending = { revision, body, id: crypto.randomUUID() };
    busy = true;
    problem = '';
    try {
      const signal = AbortSignal.any([lifetime, panel.signal]);
      const updated = await changeLocalIssue(entry.connection.id, detail, revision, pending.id, body, signal);
      if (signal.aborted) return;
      pending = undefined;
      comment = '';
      confirming = undefined;
      onLocalChange(entry, updated, revision);
    } catch (error) {
      conflicted = problemCode(error) === 'ISSUE_CHANGED';
      if (!local && ['RATE_LIMITED', 'ACCESS_DENIED', 'ACCESS_UNVERIFIED', 'INVALID_REQUEST'].includes(problemCode(error) ?? '')) {
        pending = undefined;
      }
      problem = conflicted
        ? 'The issue changed. Refresh the discussion before submitting again.'
        : local ? 'The update was not confirmed. Check the local tracker before retrying.'
          : 'The update was not confirmed. Check GitHub before retrying.';
    } finally { busy = false; }
  }
</script>

<div class="detail-panel roomy" id={`${uid}-detail-${rowKey}`}>
  <div class="detail-bar">
    <CopyButton quiet text={`#${issue.key}`} label="Copy reference" />
    <CopyButton quiet text={issue.url} label="Copy issue link" />
    <strong>Run configuration</strong>
    {#if local}
      <span class="muted">Classic Git · Factory-managed runs use a separate clone.</span>
    {:else}
    <a class="control-link" href={issue.url} target="_blank" rel="noreferrer">
      <span>{`Open on ${entry.connection.provider === 'github' ? 'GitHub' : 'Azure DevOps'}`}</span>
      <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
    </a>
    {/if}
    {#if issue.run && !launch?.state}
      <a class="primary" use:remember={`detail:${rowKey}`} href={`/runs/${encodeURIComponent(issue.run.runId)}`}>
        {issue.run.runId === startedRunId ? 'Open started run' : 'Open run'}
      </a>
    {:else if issue.state === 'open' && launch && (issue.run === null || startRefusal || launch.state)}
      {#key `${startRefusal}:${issue.run === null}`}
        <RunLaunch
          connectionId={entry.connection.id}
          initialRefusal={startRefusal}
          control={launch}
          {issue}
          {lifetime}
          onAccessLost={(error) => {
            if (accessProblem(error) !== 'AUTH_REQUIRED') return false;
            onSignedOut();
            return true;
          }}
        />
      {/key}
    {:else if launch && !issue.launch.available}
      <span class="muted">{issueLaunchText(issue.state, issue.launch.reasonCode)}</span>
    {/if}
  </div>

  <section class="description" aria-label="Issue details">
    <div class="byline"><strong>Description</strong><span class="muted">{issue.author?.displayName ?? (local ? 'Local tracker' : 'Unknown author')}</span></div>
    {#if detailLoading && !detail}
      <p class="muted">Loading issue details…</p>
    {:else if detailError && !pageFailed}
      <p role="alert">{detailError}</p>
      {#if !conflicted}<button type="button" onclick={refresh} disabled={detailLoading}>Retry details</button>{/if}
    {/if}
    {#if detail}
      {#if detail.description.content.trim()}
        {#if detail.description.format === 'text'}
          <p class="pre-body">{detail.description.content}</p>
        {:else if detail.description.format === 'markdown'}
          <div class="md-body">
            <MarkdownPreview markdown={detail.description.content}
              localRepositoryId={local && 'repositoryId' in entry.connection ? entry.connection.repositoryId : undefined} />
          </div>
        {:else}
          <div class="md-body">{@html sanitizeHtml(detail.description.content)}</div>
        {/if}
      {:else}
        <p class="muted">No description provided.</p>
      {/if}
      {#if detail.comments.items.length > 0 || detail.comments.nextCursor}
        {@const more = detail.comments.nextCursor || detail.comments.items.length > visible}
        <div class="comments-block">
          <strong>{`Recent comments (${Math.min(visible, detail.comments.items.length)}${more ? '+' : ''})`}</strong>
          <ul class="comments-list">
            {#each detail.comments.items.slice(0, visible) as comment (comment.id)}
              <li>
                <span class="comment-meta">
                  <strong>{comment.author?.displayName ?? (local ? 'Local comment' : 'Unknown')}</strong>
                  <span class="muted"><When at={comment.createdAt} ago /></span>
                </span>
                <p class="comment-text">{comment.body.content}</p>
              </li>
            {/each}
          </ul>
          {#if pageFailed}<p role="alert">{detailError}</p>{/if}
          {#if more}
            <button class="quiet-action" type="button" disabled={detailLoading || busy || conflicted} onclick={earlier}>
              {pageFailed ? 'Retry earlier comments' : 'Show earlier comments'}
            </button>
          {:else if !detailError}
            <span class="muted" role="status">End of discussion</span>
          {/if}
        </div>
      {:else}
        <p class="muted">No recent comments.</p>
      {/if}
      {#if (local || entry.connection.provider === 'github') && detail.issue.revision && !(detail.issue.state === 'closed' && comment)}
        {@const action = detail.issue.state === 'closed' ? 'Reopen' : 'Close'}
        {@const reviewed = { revision: detail.issue.revision, state: detail.issue.state }}
        <div class="local-actions">
          {#if confirming?.revision === reviewed.revision && confirming.state === reviewed.state}
            <span>{action} issue #{issue.key}? This keeps its comments and run history.</span>
            <button type="button" class="danger" disabled={busy || conflicted || detailLoading} onclick={() => void change(null)}>Confirm {action.toLowerCase()}</button>
            <button type="button" disabled={busy} onclick={() => { confirming = undefined; }}>Cancel</button>
          {:else}
            {#if local && detail.issue.state === 'open'}
            <label for={`${uid}-discussion`}>Add a comment</label>
            <textarea id={`${uid}-discussion`} bind:value={comment} rows="2" maxlength={ISSUE_BODY_MAX_LENGTH} disabled={busy}></textarea>
            <button type="button" disabled={busy || conflicted || detailLoading || !comment.trim()} onclick={() => void change(comment.trim())}>Post comment</button>
            {/if}
            <button type="button" class="danger-action" disabled={busy || conflicted || detailLoading || !!comment.trim()} onclick={() => { confirming = reviewed; }}>{action} issue</button>
          {/if}
          {#if problem}<p role="alert">{problem}</p>{/if}
          {#if conflicted}<button type="button" disabled={detailLoading} onclick={refresh}>Refresh discussion</button>{/if}
        </div>
      {:else if local && comment}
        <p role="status">This issue is closed. Copy your unsent comment before leaving.</p>
        <textarea aria-label="Add a comment" readonly value={comment}></textarea>
        <CopyButton text={comment} label="Copy unsent comment" />
        <button type="button" onclick={() => { comment = ''; pending = undefined; }}>Discard unsent comment</button>
      {/if}
    {/if}
  </section>
</div>

<style>
  .detail-panel { display: grid; grid-template-columns: minmax(0, 1fr) minmax(290px, 34%); align-items: start; }
  .detail-bar { grid-area: 1 / 2; display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); background: var(--canvas); padding: var(--space-4); min-width: 0; }
  .detail-bar strong { flex-basis: 100%; }
  .local-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .local-actions :is(label, textarea, p) { flex-basis: 100%; min-inline-size: 0; }
  .local-actions p { margin: 0; color: var(--red-ink); }
  .description { min-inline-size: 0; padding: var(--space-4) var(--space-5); display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); }
  .byline { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-3); }
  .byline span { font-size: var(--text-label); }
  .md-body { overflow: auto; }
  .ext-icon { inline-size: 13px; block-size: 13px; }
  .pre-body, .comment-text { margin: 0; white-space: pre-wrap; word-break: normal; overflow-wrap: anywhere; }
  .md-body :global(p) { margin: 0 0 var(--space-2); }
  .md-body :global(p:last-child) { margin-block-end: 0; }
  .comments-block { display: grid; gap: var(--space-2); padding-block-start: var(--space-3); border-block-start: 1px solid var(--line); }
  .comments-list { display: grid; gap: var(--space-2); margin: 0; padding: 0; list-style: none; }
  .comments-list li { display: grid; gap: 2px; padding-block: var(--space-2); }
  .comments-list li + li { border-block-start: 1px solid var(--line); }
  .comment-meta { display: flex; gap: var(--space-2); font-size: var(--text-label); }
  @container (max-width: 719px) {
    .detail-panel { grid-template-columns: minmax(0, 1fr); }
    .detail-bar { grid-area: 2 / 1; }
  }
</style>
