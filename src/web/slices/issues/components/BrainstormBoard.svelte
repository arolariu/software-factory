<script lang="ts">
  import { tick } from 'svelte';
  import type {
    BrainstormCommandDto, BrainstormDetailDto, BrainstormPost,
  } from '../../../../shared/slices/issues/brainstorm.js';
  import { tabKeys } from '../../../shell/ui/keys.js';
  import LineChanges from '../../../shell/ui/LineChanges.svelte';
  import MarkdownPreview from '../../../shell/ui/MarkdownPreview.svelte';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import { boardProblem, boardStatuses, type BoardCommandOutcome } from '../brainstorm-api.js';
  import { COMPOSER_PROMPT_MAX_LENGTH } from '../constants.js';

  const { board, local, busy, onCommand }: {
    board: BrainstormDetailDto; local: boolean; busy: boolean;
    onCommand: (input: BrainstormCommandDto) => Promise<BoardCommandOutcome>;
  } = $props();
  const uid = $props.id();
  const headings: Record<BrainstormPost['kind'], string> = {
    idea: 'Idea', guidance: 'Guidance', proposal: 'Proposal', revision: 'Revision', agree: 'Agrees', object: 'Objects',
  };
  let tab = $state(0);
  let text = $state('');
  let pendingGuidance: Extract<BrainstormCommandDto, { text: string }> | undefined;
  let seen = $state(0);
  let refining = $state(false);
  let editor = $state<HTMLTextAreaElement>();
  let log = $state<HTMLDivElement>();
  let follow = $state(true);
  const active = $derived(board.state === 'discussing');
  const paused = $derived(board.state === 'paused');
  const ready = $derived(board.state === 'ready');
  const approved = $derived(board.votes.filter(vote => vote.verdict === 'agree').length);
  const unanimous = $derived(ready && approved === board.roster.length && !!board.current);
  const unread = $derived(board.posts.filter(p => p.sequence > seen).length);
  const spent = $derived(board.roster.reduce((n, p) => n + (p.credits ?? 0), 0));
  const unknown = $derived(board.roster.filter(p => p.credits === null).length);
  const partial = $derived(unknown > 0 || board.roster.some(p => p.usageIncomplete));
  const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
  const agentNames = $derived(board.roster.map(agent => `Agent ${agent.peer} · ${agent.model}`));

  function postLabel(post: BrainstormPost) {
    const round = post.round ? `Round ${post.round} · ` : '';
    return `${round}${headings[post.kind]}${post.version ? ` · v${post.version}` : ''}`;
  }

  function jump() {
    if (log) log.scrollTop = log.scrollHeight;
    seen = board.sequence;
    follow = true;
  }
  $effect(() => {
    if (!tab && log && follow) {
      void board.sequence;
      void tick().then(jump);
    }
    if (!ready) refining = false;
  });
  function select(index: number) {
    tab = index;
    if (!index) follow = true;
  }
  async function refine() {
    refining = true;
    select(0);
    await tick();
    editor?.focus();
  }
  type Action = BrainstormCommandDto['action'];
  const request = () => ({ requestId: crypto.randomUUID(), expectedSequence: board.sequence });
  async function act(action: Action) {
    if (busy) return;
    if (action === 'approve') {
      if (unanimous && board.current && tab === 1 && !text.trim()) {
        await onCommand({ ...request(), action, version: board.current.version });
      }
    } else if (action === 'refine' || action === 'post') {
      const message = text.trim();
      if (!message) return;
      // The original action and sequence are part of the receipt, even if consensus changed.
      const input = pendingGuidance?.text === message ? pendingGuidance : { ...request(), action, text: message };
      const outcome = await onCommand(input);
      pendingGuidance = outcome === 'uncertain' ? input : undefined;
      if (outcome === 'accepted') text = '';
    } else await onCommand({ ...request(), action });
  }
</script>

<div class="board">
  <div class="row">
    <StatusChip status={boardStatuses[board.state]} />
    <span data-numeric>{`Round ${board.round} · ${approved} of ${board.roster.length} agree`}</span>
    <span class="muted usage" data-numeric>
      {unknown === board.roster.length ? 'Usage not measured' : `${format.format(spent)} measured credits${partial ? ' (partial)' : ''}`}
    </span>
  </div>
  <div class="roster" aria-label="Agents">
    {#each board.roster as agent (agent.peer)}
      {@const usage = agent.credits === null ? 'Not measured' : `${format.format(agent.credits)} credits${agent.usageIncomplete ? ' (partial)' : ''}`}
      <span>{`${agentNames[agent.peer - 1]} · ${agent.reasoningEffort ?? 'Default'} · ${usage}`}</span>
    {/each}
  </div>
  {#if board.missingContext?.length}
    <p class="notice" role="status" aria-label="Missing repository context">
      The factory could not load repository {board.missingContext.join(' and ')}. Check the draft for missing context.
    </p>
  {/if}
  {#if board.problem}
    <p class="notice" role="alert">{boardProblem(board.problem, ready && !local ? 'github-publication' : undefined)}</p>
  {:else if paused}
    <p role="status">No agents are running. Review the remaining objections or add guidance before continuing.</p>
  {:else if active}
    <p class="muted" role="status">{`Discussing this version · ${board.remaining} automatic rounds left.`}</p>
  {:else if ready}
    <p role="status">All agents agree. Review the work item to approve it, or refine it together.</p>
  {:else if board.state === 'archived'}
    <p class="muted">Archived on this Factory. Resuming won’t start a round.</p>
  {/if}
  {#if board.publication}
    <div class="notice" role="status">
      Created <a href={board.publication.url}>{`${local ? 'local issue' : 'GitHub issue'} #${board.publication.key}`}</a>.
      {#if board.publication.missingLabels.length} {`Missing labels: ${board.publication.missingLabels.join(', ')}.`}{/if}
      {#if board.publication.unverified.length} {`Check these fields on the issue: ${board.publication.unverified.join(', ')}.`}{/if}
    </div>
  {/if}
  <div class="proof-tabs" role="tablist" aria-label="Brainstorm views" use:tabKeys={select}>
    {#each ['Message board', 'Work item'] as name, i}
      <button type="button" role="tab" aria-selected={tab === i} id={`${uid}-tab-${i}`}
        aria-controls={`${uid}-panel`} tabindex={tab === i ? 0 : -1} onclick={() => select(i)}>
        {name}{#if i === 0 && unread}{` · ${unread} new`}{:else if i === 1 && board.current}{` · v${board.current.version}`}{/if}
      </button>
    {/each}
  </div>
  <div class="pane" role="tabpanel" id={`${uid}-panel`} aria-labelledby={`${uid}-tab-${tab}`}>
    {#if tab === 0}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="posts" role="log" aria-label="Shared messages" aria-live="polite" tabindex="0" bind:this={log}
        onscroll={event => {
          const node = event.currentTarget;
          follow = node.scrollHeight - node.scrollTop - node.clientHeight < 16;
        }}>
        {#each board.posts as post (post.sequence)}
          <article>
            <div class="row">
              <strong>{post.peer ? agentNames[post.peer - 1] : 'You'}</strong>
              <span class="muted">{postLabel(post)}</span>
              <time datetime={post.at}>{new Date(post.at).toLocaleTimeString()}</time>
            </div>
            <p>{post.text}</p>
          </article>
        {:else}
          <p class="muted">No shared messages.</p>
        {/each}
      </div>
      {#if !follow && unread}
        <button type="button" class="quiet-action" onclick={jump}>{`Jump to ${unread} new messages`}</button>
      {/if}
      {#if active || paused || (ready && (refining || text.trim()))}
        <label for={`${uid}-message`}>Message the agents</label>
        <textarea id={`${uid}-message`} bind:this={editor} bind:value={text} rows="3"
          disabled={busy} maxlength={COMPOSER_PROMPT_MAX_LENGTH} placeholder="Add a constraint, answer a question or suggest a change…"></textarea>
        <div class="row">
          <span class="muted">{paused ? 'Post guidance, then continue one round.' : 'New guidance clears the earlier votes.'}</span>
          <button type="button" class="primary" disabled={busy || !text.trim()} onclick={() => void act(ready ? 'refine' : 'post')}>
            {ready ? 'Refine for one round' : 'Post message'}
          </button>
        </div>
      {/if}
    {:else if board.current}
      {@const candidate = board.current}
      <h3>{candidate.title}</h3>
      <p class="muted">Labels: {candidate.labels.join(', ') || 'None'}</p>
      <MarkdownPreview markdown={candidate.body} />
      <p class="muted">{candidate.summary}</p>
      {#if board.previous}
        {@const previous = board.previous}
        <details>
          <summary>{`Compare v${previous.version} with v${candidate.version}`}</summary>
          <LineChanges before={[previous.title, previous.body, ...previous.labels].join('\n')}
            after={[candidate.title, candidate.body, ...candidate.labels].join('\n')} label="Draft changes" />
        </details>
      {/if}
      <div class="votes">
        {#each board.votes as vote (vote.peer)}
          <p><strong>{`${agentNames[vote.peer - 1]} ${headings[vote.verdict].toLowerCase()}:`}</strong> {vote.explanation}</p>
        {:else}<p class="muted">No votes on the current direction yet.</p>{/each}
      </div>
    {:else}
      <p class="muted">{board.publication ? 'The published discussion is no longer retained.' : 'No draft yet.'}</p>
    {/if}
  </div>
  <div class="actions">
    {#if active || paused || ready}
      <button type="button" disabled={busy} onclick={() => void act('archive')}>Archive</button>
    {/if}
    {#if active}
      <button type="button" disabled={busy} onclick={() => void act('pause')}>Pause</button>
    {:else if paused}
      <button type="button" disabled={busy || !!text.trim() || board.problem === 'BRAINSTORM_CONTEXT_FULL'}
        onclick={() => void act('continue')}>Continue one round</button>
    {:else if ready}
      <button type="button" disabled={busy} onclick={() => void refine()}>Refine</button>
      {#if tab === 1 && unanimous}
        <button type="button" class="primary" disabled={busy || !!text.trim()} onclick={() => void act('approve')}>
          {local ? 'Approve and create local issue' : 'Approve and create GitHub issue'}
        </button>
      {:else if tab === 0}
        <button type="button" class="primary" onclick={() => select(1)}>Review work item</button>
      {/if}
    {:else if board.state === 'archived'}
      <button type="button" disabled={busy} onclick={() => void act('resume')}>Resume</button>
    {:else if board.state === 'uncertain'}
      <button type="button" disabled={busy} onclick={() => void act('recheck')}>Recheck</button>
    {/if}
  </div>
</div>

<style>
  .board, .pane, .votes { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-3); }
  .row, .roster, .actions { display: flex; align-items: center; gap: var(--space-2); flex-wrap: wrap; }
  .row > button, .usage, time { margin-inline-start: auto; }
  .roster, time { color: var(--muted); font-size: var(--text-label); }
  .roster { column-gap: var(--space-4); }
  h3, p { margin: 0; }
  h3 { font-size: var(--text-section); }
  .posts { max-block-size: 35dvh; overflow: auto; overscroll-behavior: contain; }
  .posts:focus-visible { outline: 2px solid var(--link); outline-offset: -2px; }
  article { padding: var(--space-2) var(--space-1); }
  article + article, .votes, .actions { border-block-start: 1px solid var(--line); }
  article p { white-space: pre-wrap; margin-block-start: var(--space-1); }
  .votes, .actions { padding-block-start: var(--space-3); }
  .actions { justify-content: end; }
  label, summary { font-size: var(--text-label); font-weight: 650; }
  textarea { resize: vertical; font: inherit; }
</style>
