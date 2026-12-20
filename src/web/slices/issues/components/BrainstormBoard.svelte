<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import type {
    BrainstormCommandDto, BrainstormDetailDto, BrainstormPost, BrainstormRecoveryDto,
  } from '../../../../shared/slices/issues/brainstorm.js';
  import { BRAINSTORM_CORRECTIONS } from '../../../../shared/slices/issues/constants.js';
  import { icons } from '../../../shell/ui/icons.js';
  import { accessProblem, problemCode } from '../../../shell/http/client.js';
  import { submitKey, tabKeys } from '../../../shell/ui/keys.js';
  import { tooltip } from '../../../shell/ui/tooltip.svelte.js';
  import LineChanges from '../../../shell/ui/LineChanges.svelte';
  import MarkdownPreview from '../../../shell/ui/MarkdownPreview.svelte';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import { boardProblem, boardStatuses, readRecovery, type BoardCommandOutcome } from '../brainstorm-api.js';
  import { COMPOSER_PROMPT_MAX_LENGTH } from '../constants.js';
  import BrainstormHorizon from './BrainstormHorizon.svelte';
  import BrainstormRecap from './BrainstormRecap.svelte';

  const { board, connectionId, local, busy, onCommand, onLost }: {
    board: BrainstormDetailDto; local: boolean; busy: boolean;
    connectionId: string; onLost: (problem: unknown) => void;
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
  let selected = $state<number>();
  let selectionTop = 0;
  let latestTop = 0;
  let details = $state(false);
  let still = $state<boolean>();
  let recapVersion = $state<number>();
  const controller = new AbortController();
  onDestroy(() => controller.abort());
  let checking = $state(false), recoveryError = $state('');
  let preview = $state.raw<{ plan: BrainstormRecoveryDto; command: BrainstormCommandDto }>();
  const recovery = $derived(preview?.command.expectedSequence === board.sequence ? preview : undefined);
  const progress = $derived(board.progress);
  const failed = $derived(progress?.steps.filter(s => s.status === 'failed') ?? []);
  const targetVersion = $derived((board.current?.version ?? 0) + 1);
  const recoveryLabel = $derived(board.recovery === 'review_saved' ? 'Review saved proposals' :
    progress?.stage === 'draft' ? 'Retry drafting' : failed.length > 1 ? `Retry ${failed.length} failed agents` :
      failed.length === 1 ? 'Retry this agent' : 'Review remaining steps');
  const active = $derived(board.state === 'discussing');
  const paused = $derived(board.state === 'paused');
  const ready = $derived(board.state === 'ready');
  const approvedForCreation = $derived(board.state === 'publishing' || board.state === 'uncertain' || board.state === 'published');
  const recoveryProblem = $derived(board.problem === 'BRAINSTORM_CHANGED'
    ? 'The discussion or repository context changed. Review the new turn estimate before confirming.'
    : board.problem && boardProblem(board.problem));
  const incompleteLegacy = $derived(paused && board.decisionBasis === 'draft' && !progress && !board.recovery &&
    board.round > 0 && board.problem !== 'BRAINSTORM_CONTEXT_FULL' &&
    !board.posts.some(post => post.round === board.round && post.kind === 'revision'));
  const writing = $derived(!tab && (active || paused || (ready && (refining || !!text.trim()))));
  const approved = $derived(board.votes.filter(vote => vote.verdict === 'agree').length);
  const verdicts = $derived(new Map(board.votes.map(vote => [vote.peer, vote.verdict])));
  const recapTotals = $derived.by(() => {
    const totals = new Map<number, number>();
    const ballot = new Map<number, boolean>();
    let round = 0;
    for (const post of board.posts) {
      if (post.round !== round) { round = post.round; ballot.clear(); }
      // Context review can replace a verdict in the same round. Legacy draft votes carry a version.
      if (post.peer && post.version === null && (post.kind === 'agree' || post.kind === 'object')) {
        ballot.set(post.peer, post.kind === 'agree');
      }
      if (post.kind === 'revision' && ballot.size === board.roster.length) {
        totals.set(round, [...ballot.values()].filter(Boolean).length);
      }
    }
    if (progress?.stage === 'complete') totals.set(board.round, approved);
    return totals;
  });
  const unanimous = $derived(ready && approved === board.roster.length && !!board.current);
  const unread = $derived(board.posts.filter(p => p.sequence > seen).length);
  const current = $derived(follow ? board.posts.at(-1) : board.posts.findLast(p => p.sequence <= (selected ?? seen)));
  const spent = $derived(board.roster.reduce((n, p) => n + (p.credits ?? 0), 0));
  const unknown = $derived(board.roster.filter(p => p.credits === null).length);
  const partial = $derived(unknown > 0 || board.roster.some(p => p.usageIncomplete));
  const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 3 });
  const sources = new Intl.ListFormat('en');
  const clock = new Intl.DateTimeFormat(undefined, { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' });
  const agentNames = $derived(board.roster.map(agent => `Agent ${agent.peer} · ${agent.model}`));
  const stepNames = $derived(new Map(progress?.steps.map(s => [s.peer, s.status])));

  async function previewRecovery() {
    if (checking || busy) return;
    const expectedSequence = board.sequence;
    checking = true;
    recoveryError = '';
    try {
      const plan = await readRecovery(connectionId, board.id, controller.signal);
      if (controller.signal.aborted || board.sequence !== expectedSequence) return;
      preview = { plan, command: { requestId: crypto.randomUUID(), expectedSequence, action: plan.action,
        attempt: plan.attempt, planId: plan.planId } };
    } catch (problem) {
      if (controller.signal.aborted) return;
      if (accessProblem(problem) || problemCode(problem) === 'NOT_FOUND') onLost(problem);
      else recoveryError = boardProblem(problemCode(problem));
    } finally { checking = false; }
  }

  function postLabel(post: BrainstormPost) {
    const round = post.round ? `Round ${post.round} · ` : '';
    const version = post.kind === 'proposal' ? `based on v${post.version}` : `v${post.version}`;
    return `${round}${headings[post.kind]}${post.version ? ` · ${version}` : ''}`;
  }

  function jump() {
    if (!log || tab) return;
    log.scrollTop = log.scrollHeight;
    latestTop = log.scrollTop;
    seen = board.sequence;
    follow = true;
    selected = undefined;
  }
  function showPost(post: BrainstormPost) {
    const row = log?.querySelector<HTMLTableRowElement>(`[data-sequence="${post.sequence}"]`);
    if (!log || !row) return;
    follow = false;
    selected = post.sequence;
    const offset = row.getBoundingClientRect().top - log.getBoundingClientRect().top;
    const header = log.querySelector('thead')!.offsetHeight;
    log.scrollTop += offset - Math.max(header, (log.clientHeight - row.offsetHeight) / 2);
    selectionTop = log.scrollTop;
  }
  function trackSize(node: HTMLElement) {
    const pane = node.parentElement!;
    const observer = new ResizeObserver(() => {
      if (follow) {
        jump();
        // A tall recovery notice can leave less room than the disk and one log row.
        pane.scrollTop = pane.scrollHeight;
      }
      else if (selected && node.scrollTop === selectionTop && current) showPost(current);
    });
    observer.observe(node);
    observer.observe(pane);
    return () => observer.disconnect();
  }
  function move(event: KeyboardEvent, index: number) {
    if (event.key !== 'ArrowUp' && event.key !== 'ArrowDown') return;
    event.preventDefault();
    const post = board.posts[index + (event.key === 'ArrowUp' ? -1 : 1)];
    if (!post) return;
    showPost(post);
    log?.querySelector<HTMLButtonElement>(`[data-sequence="${post.sequence}"] button`)?.focus({ preventScroll: true });
  }
  $effect(() => {
    if (!tab && log && follow) {
      void board.sequence;
      void tick().then(() => { if (follow) jump(); });
    }
    if (!ready) refining = false;
  });
  function select(index: number, version?: number) {
    tab = index;
    recapVersion = version;
    if (!index) { selected = undefined; follow = true; }
  }
  async function inspect(post: BrainstormPost) {
    select(0);
    await tick();
    showPost(post);
    log?.querySelector<HTMLButtonElement>(`[data-sequence="${post.sequence}"] button`)?.focus({ preventScroll: true });
  }
  async function refine() {
    refining = true;
    select(0);
    await tick();
    editor?.focus();
  }
  type Action = Exclude<BrainstormCommandDto['action'], 'rename' | 'retry' | 'review_saved'>;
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
  <div class="summary">
    <StatusChip status={boardStatuses[board.state]} />
    <span class="round" data-numeric>{board.round ? `Round ${board.round}` : active ? 'Preparing agents' : 'No rounds yet'}</span>
    {#if active}<span class="muted remaining">{`${board.remaining} automatic round${board.remaining === 1 ? '' : 's'} left`}</span>{/if}
    <button type="button" class="usage" aria-expanded={details}
      {@attach tooltip('Agent models, effort and measured usage')} onclick={() => details = !details}>
      <span data-numeric>{unknown === board.roster.length ? 'Usage not measured' : `${format.format(spent)} measured credits${partial ? ' (partial)' : ''}`}</span>
      <svg viewBox="0 0 24 24" aria-hidden="true"><path d={icons.chevron}/></svg>
    </button>
    <div class="agreement">
      <div class="seats" class:many={board.roster.length > 6} aria-hidden="true">
        {#each board.roster as agent (agent.peer)}
          {@const verdict = verdicts.get(agent.peer)}
          <span data-verdict={verdict} {@attach tooltip(`${agentNames[agent.peer - 1]} · ${verdict ? headings[verdict] : 'Waiting'}`)}>
            <svg viewBox="0 0 24 24"><path d={verdict === 'agree' ? icons.check : verdict === 'object' ? 'M5 21V4c5-4 9 4 15 0v10c-6 4-10-4-15 0' : 'M6 12h12'}/></svg>
          </span>
        {/each}
      </div>
      <strong data-numeric aria-live="polite">{`${approved} of ${board.roster.length} agree`}</strong>
    </div>
  </div>
  {#if details}
    <!-- svelte-ignore a11y_no_noninteractive_tabindex (Scrollable with a large roster.) -->
    <div class="roster" role="region" aria-label="Agents" tabindex="0">
      {#each board.roster as agent (agent.peer)}
        {@const usage = agent.credits === null ? 'Not measured' : `${format.format(agent.credits)} credits${agent.usageIncomplete ? ' (partial)' : ''}`}
        {@const verdict = verdicts.get(agent.peer)}
        <div>
          <span>{`${agentNames[agent.peer - 1]} · ${agent.reasoningEffort ?? 'Default'} · ${usage}`}</span>
          <strong>{stepNames.get(agent.peer) ?? (verdict ? headings[verdict] : 'Waiting')}</strong>
        </div>
      {/each}
    </div>
  {/if}
  {#if board.missingContext?.length}
    {@const missing = board.missingContext.map(source => source === 'recent_issues' ? 'recent issues' : source)}
    <p class="notice missing" role="status" aria-label="Missing repository context">
      {`Could not verify ${sources.format(missing)}. Check the draft.`}
    </p>
  {/if}
  {#if active && progress}
    <div class="progress" role="status">
      <span class:current-step={progress.stage === 'propose'}>{`Proposals ${progress.proposals}/${board.roster.length}`}</span>
      <span class:current-step={progress.stage === 'verdict'}>{`Idea verdicts ${progress.verdicts}/${board.roster.length}`}</span>
      {#if progress.stage === 'draft'}
        <strong>{`Agent ${progress.writer} writing v${targetVersion}…`}</strong>
      {:else if progress.stage === 'complete'}<span>Round saved</span>{/if}
      {#if progress.corrections}<span>{`Corrections ${progress.corrections}/${BRAINSTORM_CORRECTIONS}`}</span>{/if}
    </div>
  {/if}
  {#if paused && board.recovery}
    <div class="recovery">
      <p role="alert">
        {#if board.recovery === 'review_saved'}
          {`${board.roster.length} proposals saved.`} The earlier repository context cannot be verified. No idea verdicts were recorded.
        {:else if progress?.stage === 'draft'}
          {#if board.problem === 'DRAFT_INVALID_RESPONSE'}The writer could not produce a valid work item within the automatic correction limit.
          {:else if board.problem === 'DRAFT_TIMEOUT'}Writing timed out.
          {:else if recoveryProblem}{recoveryProblem}
          {:else}Writing stopped.{/if}
          {`Draft v${targetVersion} was not saved.`} {board.current ? `v${board.current.version} is unchanged.` : 'No draft yet.'}
          {`${progress.verdicts} idea verdicts saved.`}
        {:else}
          {#if board.problem === 'DRAFT_INVALID_RESPONSE'}
            {progress?.stage === 'verdict' ? 'Idea verdicts' : 'Proposals'} incomplete after automatic correction. Valid replies are saved.
          {:else if board.problem === 'DRAFT_TIMEOUT'}An agent timed out. Valid replies are saved.
          {:else}{recoveryProblem || 'Discussion paused.'}{/if}
          {#if failed.length}Incomplete: {failed.map(s => `Agent ${s.peer}`).join(', ')}.{/if}
        {/if}
      </p>
      {#if recovery}
        {@const plan = recovery.plan}
        <div class="estimate">
          {#if plan.context !== 'unchanged'}
            <p>Repository context {plan.context === 'changed' ? 'changed' : 'could not be verified'}. Documentation, labels or recent issues may differ. Keep the proposals and collect fresh verdicts before drafting.</p>
          {/if}
          <p>{`${plan.stage === 'draft' ? 'Writer' : 'Agents'}: ${plan.peers.join(', ')}.`}
            {`${plan.normal} model turn${plan.normal === 1 ? '' : 's'} to finish this round, up to ${plan.maximum} with corrections.`}</p>
          <button type="button" class="primary" disabled={busy || !!text.trim()} onclick={async () => {
            if (recovery && await onCommand(recovery.command) !== 'uncertain') preview = undefined;
          }}>{plan.action === 'review_saved' ? 'Confirm review' : 'Confirm retry'}</button>
          <button type="button" disabled={busy} onclick={() => preview = undefined}>Cancel</button>
        </div>
      {:else}
        <button type="button" class="primary" disabled={busy || checking || !!text.trim()} onclick={() => void previewRecovery()}>
          {checking ? 'Checking context…' : recoveryLabel}
        </button>
      {/if}
      {#if recoveryError}<p role="alert">{recoveryError}</p>{/if}
    </div>
  {:else if incompleteLegacy}
    <p class="notice" role="alert">
      {#if board.problem}{boardProblem(board.problem)} {/if}
      The factory couldn't verify one proposal per agent for the current guidance. Choose Continue one round to collect fresh proposals.
    </p>
  {:else if board.problem}
    <p class="notice" role="alert">{boardProblem(board.problem, ready && !local ? 'github-publication' : undefined)}</p>
  {:else if paused}
    <p role="status">No agents are running. Review the remaining objections or add guidance before continuing.</p>
  {:else if ready}
    <p role="status">{board.decisionBasis === 'idea' ? 'Idea agreed · Draft for your review. The agents did not vote on the final wording.' :
      'All agents agree. Review the work item to approve it, or refine it together.'}</p>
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
    {#each ['Message board', 'Work item', 'Recaps'] as name, i}
      <button type="button" role="tab" aria-selected={tab === i} id={`${uid}-tab-${i}`}
        aria-controls={`${uid}-panel`} tabindex={tab === i ? 0 : -1} onclick={() => select(i)}>
        {#if i < 2}
        <svg viewBox="0 0 24 24" aria-hidden="true"><path d={i ? 'M5 3h10l4 4v14H5Z M14 3v5h5M9 12h6m-6 4h5' : 'M4 4h16v13H9l-5 4Z M8 9h8m-8 4h5'}/></svg>
        {/if}
        {name}{#if i === 0 && unread}{` · ${unread} new`}{:else if i === 1 && board.current}{` · v${board.current.version}`}{/if}
      </button>
    {/each}
  </div>
  <div class="pane" class:draft={tab !== 0} role="tabpanel" tabindex={tab ? 0 : undefined}
    id={`${uid}-panel`} aria-labelledby={`${uid}-tab-${tab}`}>
    {#if tab === 0}
      <!-- The log is the first tab stop after the tabs, including on a 20-agent board. -->
      <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
      <div class="posts" role="log" aria-label="Shared messages" aria-live="polite" tabindex="0" bind:this={log}
        {@attach trackSize}
        onscroll={event => {
          const node = event.currentTarget;
          // A queued programmatic scroll can arrive after reflow but before ResizeObserver.
          if (follow && node.scrollTop === latestTop) return;
          if (selected !== undefined && node.scrollTop === selectionTop) return;
          selected = undefined;
          follow = node.scrollHeight - node.scrollTop - node.clientHeight < 16;
        }}>
        {#if board.posts.length}
          <table aria-label="Brainstorm messages">
            <thead><tr><th>Time</th><th>From</th><th>Type</th><th>Message</th></tr></thead>
            <tbody>
              {#each board.posts as post, index (post.sequence)}
                {@const author = post.peer ? agentNames[post.peer - 1] ?? `Agent ${post.peer} · Model unavailable` : 'You'}
                {@const chosen = current?.sequence === post.sequence}
                <tr data-sequence={post.sequence} aria-current={chosen}>
                  <td><time datetime={post.at}>{clock.format(new Date(post.at))}</time></td>
                  <td><button class="sender" type="button" tabindex={chosen ? 0 : -1}
                    {@attach tooltip({ text: author, detail: 'Show this message in Event horizon. Use the up and down arrows to browse.' })}
                    onclick={() => showPost(post)} onkeydown={event => move(event, index)}>{author}</button></td>
                  <td>
                    {#if post.kind === 'revision' && post.version}
                      {@const version = post.version}
                      <button type="button" class="recap-link" onclick={() => select(2, version)}>{`Round ${post.round} recap`}</button>
                    {:else}
                      <span class="kind" data-kind={post.kind} class:blocker={paused && post.round === board.round &&
                        post.kind === 'object' && post.peer !== null && verdicts.get(post.peer) === 'object'}>{postLabel(post)}</span>
                    {/if}
                  </td>
                  <td>
                    {#if post.kind === 'revision'}
                      {@const agrees = recapTotals.get(post.round)}
                      <section class="round-summary" aria-label={`Round ${post.round} recap`}>
                        <strong>Draft v{post.version} · {agrees === undefined ? 'Earlier draft review' :
                          `${agrees} of ${board.roster.length} agree on the idea`}</strong>
                        <span>{post.text}</span>
                      </section>
                    {:else}{post.text}{/if}
                  </td>
                </tr>
              {/each}
            </tbody>
          </table>
        {:else}
          <p class="muted">No shared messages.</p>
        {/if}
      </div>
      {#if board.posts.length}
        <BrainstormHorizon {board} post={current} bind:still label={current ? headings[current.kind] : ''} onShow={showPost} />
      {/if}
      {#if !follow}
        <button type="button" class="quiet-action jump" onclick={jump}>
          {unread ? `Jump to ${unread} new message${unread === 1 ? '' : 's'}` : 'Back to latest'}
        </button>
      {/if}
    {:else if tab === 2}
      {#key board.current?.version}
        <BrainstormRecap {board} {connectionId} bind:version={recapVersion} onShow={inspect} {onLost} />
      {/key}
    {:else if board.current}
      {@const candidate = board.current}
      {#if board.decisionBasis === 'idea'}
        <strong>
          {#if ready}Review the exact text before creating the issue.
          {:else if board.publication}Published work item
          {:else if approvedForCreation}Approved draft
          {:else if progress?.stage === 'complete' && board.votes.some(vote => vote.verdict === 'object')}Provisional draft
          {:else}Last saved draft · v{candidate.version}{/if}
        </strong>
      {/if}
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
      {#if !approvedForCreation}<p class="muted">Only approval creates a work item. This never starts a coding run.</p>{/if}
    {:else}
      <p class="muted">{board.publication ? 'The published discussion is no longer retained.' : 'No draft yet.'}</p>
    {/if}
  </div>
  {#if active || paused || ready || board.state === 'archived' || board.state === 'uncertain'}
  <div class="actions">
    {#if writing}
      <div class="compose">
        <textarea aria-label="Message the agents" bind:this={editor} bind:value={text} rows="1"
          onkeydown={event => submitKey(event, () => void act(ready ? 'refine' : 'post'))}
          disabled={busy} maxlength={COMPOSER_PROMPT_MAX_LENGTH} placeholder="Message the agents…"></textarea>
        <button type="button" class="primary" disabled={busy || !text.trim()} onclick={() => void act(ready ? 'refine' : 'post')}>
          {ready ? 'Refine for one round' : 'Post message'}
          <svg viewBox="0 0 24 24" aria-hidden="true"><path d="m3 4 18 8-18 8 3-8Z M6 12h15"/></svg>
        </button>
      </div>
    {/if}
    {#if active || paused || ready}
      <button type="button" disabled={busy} onclick={() => void act('archive')}>Archive</button>
    {/if}
    {#if active}
      <button type="button" disabled={busy} onclick={() => void act('pause')}>Pause agents</button>
    {:else if paused && !board.recovery}
      <button type="button" disabled={busy || !!text.trim() || board.problem === 'BRAINSTORM_CONTEXT_FULL'}
        onclick={() => void act('continue')}>Continue one round</button>
    {:else if ready}
      <button type="button" disabled={busy} onclick={() => void refine()}>Refine</button>
      {#if tab === 1 && unanimous}
        <button type="button" class="primary" disabled={busy || !!text.trim()} onclick={() => void act('approve')}>
          {local ? 'Approve and create local issue' : 'Approve and create GitHub issue'}
        </button>
      {:else if tab !== 1}
        <button type="button" class="primary" onclick={() => select(1)}>Review work item</button>
      {/if}
    {:else if board.state === 'archived'}
      <button type="button" disabled={busy} onclick={() => void act('resume')}>Resume</button>
    {:else if board.state === 'uncertain'}
      <button type="button" disabled={busy} onclick={() => void act('recheck')}>Recheck</button>
    {/if}
    {#if writing}
      <span class="muted hint">{paused && board.recovery ? 'New guidance starts a different review.' :
        paused ? 'Post guidance, then continue one round.' : 'New guidance clears the earlier votes.'}</span>
    {/if}
  </div>
  {/if}
</div>

<style>
  .pane, .votes { display: grid; grid-template-columns: minmax(0, 1fr); }
  .board { --inset: var(--space-5); display: flex; flex-direction: column; flex: auto; min-block-size: 0; }
  .board > :not(.pane) { flex-shrink: 0; }
  .progress, .recovery, .estimate { display: flex; gap: var(--space-2) var(--space-4); flex-wrap: wrap; align-items: center; }
  .progress { padding: 0 var(--inset) var(--space-2); font-size: var(--text-label); color: var(--muted); }
  .current-step, .progress strong { color: var(--action); font-weight: 650; }
  .recovery { background: var(--amber-fill); color: var(--amber-ink); padding: var(--space-3) var(--inset); }
  .recovery > p, .estimate p { flex: 1 1 42ch; }
  .estimate { flex-basis: 100%; }
  .recap-link { padding: 0; border: 0; background: transparent; color: var(--action); font-weight: 650; }
  tr:has(.recap-link) { background: var(--selection); }
  .round-summary { display: grid; gap: var(--space-1); }
  .round-summary strong { font-size: var(--text-label); }
  .summary, .agreement, .actions, .compose { display: flex; align-items: center; gap: var(--space-3); flex-wrap: wrap; }
  .summary { padding: var(--space-3) var(--inset); column-gap: var(--space-4); }
  .round { font-weight: 600; }
  .remaining, .usage, .roster, .hint, time, .kind { color: var(--muted); font-size: var(--text-label); }
  .usage, .sender, .proof-tabs button { display: inline-flex; align-items: center; gap: var(--space-1); }
  .usage, .sender { border: 0; padding: 0; background: transparent; text-align: start; }
  .usage:hover, .sender:hover { color: var(--action); text-decoration: underline; text-underline-offset: 3px; }
  .usage[aria-expanded='true'] svg { transform: rotate(180deg); }
  svg { flex: none; width: 16px; height: 16px; stroke: currentColor; fill: none; stroke-width: 1.7; stroke-linecap: round; stroke-linejoin: round; }
  .agreement { margin-inline-start: auto; gap: var(--space-4); }
  .seats { display: flex; gap: var(--space-1); }
  .seats span { display: grid; place-items: center; inline-size: 26px; block-size: 26px; border: 1px solid var(--line); border-radius: 50%; color: var(--muted); background: var(--quiet); }
  .seats [data-verdict='agree'] { background: var(--green-fill); color: var(--green-ink); }
  .seats [data-verdict='object'] { background: var(--amber-fill); color: var(--amber-ink); }
  .many { display: grid; grid-template-columns: repeat(10, 18px); gap: 3px; }
  .many span { inline-size: 18px; block-size: 18px; }
  .many svg { width: 12px; height: 12px; stroke-width: 2; }
  .roster { max-block-size: 24dvh; overflow: auto; padding-inline: var(--inset); background: var(--quiet); }
  .roster div { display: flex; justify-content: space-between; gap: var(--space-2); padding-block: var(--space-2); border-top: 1px solid var(--line); }
  .proof-tabs { padding-inline: var(--inset); gap: var(--space-5); }
  .proof-tabs [role='tab'] { padding-inline: 0; background: transparent; gap: var(--space-2); }
  .proof-tabs [aria-selected='true'] { color: var(--action); }
  .board > p, .board > .notice { margin: 0 var(--inset) var(--space-2); }
  h3, p { margin: 0; }
  h3 { font-size: var(--text-section); }
  .pane { flex: 1; min-block-size: 0; overflow: auto; grid-template-rows: auto minmax(92px, 1fr) auto; }
  .pane:not(.draft) { container: discussion / size; }
  .posts { grid-row: 2; contain: size; overflow: auto; overflow-anchor: none; overscroll-behavior: contain; scrollbar-gutter: stable; }
  .posts:focus-visible, .roster:focus-visible, .draft:focus-visible { outline: 2px solid var(--link); outline-offset: -2px; }
  .posts > p { padding: var(--inset); }
  table { width: 100%; table-layout: fixed; border-spacing: 0; }
  th, td { text-align: start; vertical-align: middle; padding: var(--space-2) var(--space-3); border-bottom: 1px solid var(--line); }
  th { color: var(--muted); font-size: var(--text-label); font-weight: 600; background: var(--quiet); position: sticky; inset-block-start: 0; z-index: 1; }
  th:first-child, td:first-child { padding-inline-start: var(--inset); }
  th:first-child { width: 92px; }
  th:nth-child(2) { width: 190px; }
  th:nth-child(3) { width: 170px; }
  td:last-child { white-space: pre-wrap; padding-inline-end: var(--inset); overflow-wrap: anywhere; }
  time { font-family: var(--mono); }
  .sender { display: block; max-inline-size: 100%; overflow: hidden; white-space: nowrap; text-overflow: ellipsis; font-weight: 650; }
  .kind { font-weight: 600; }
  .kind.blocker { color: var(--amber-ink); }
  .kind[data-kind='agree'] { color: var(--green-ink); }
  .kind[data-kind='revision'] { color: var(--blue-ink); }
  tr[aria-current='true'] { background: color-mix(in srgb, var(--selection) 54%, var(--surface)); }
  tr[aria-current='true'] .sender { color: var(--action); }
  .jump { justify-self: center; }
  .draft { grid-template-rows: none; align-content: start; gap: var(--space-3); padding: var(--inset); }
  .votes, .actions { border-block-start: 1px solid var(--line); gap: var(--space-3); }
  .votes { padding-block-start: var(--space-3); }
  .actions { padding: var(--space-4) var(--inset); justify-content: end; }
  .compose { flex: 1 1 360px; flex-wrap: nowrap; min-inline-size: 0; }
  .compose button { min-block-size: 36px; }
  .hint { flex-basis: 100%; }
  summary { font-size: var(--text-label); font-weight: 650; }
  textarea { flex: 1; min-inline-size: 0; resize: vertical; min-block-size: 36px; max-block-size: 20dvh; font: inherit; }
  @media (max-width: 850px) {
    .seats { display: none; }
    th:nth-child(2) { width: 120px; }
    th:nth-child(3) { width: 142px; }
  }
  @media (max-width: 680px) {
    .board { --inset: var(--space-4); }
    .summary { gap: var(--space-1) var(--space-3); padding-block: var(--space-2); }
    .missing, .recovery { font-size: var(--text-label); padding-block: var(--space-1); }
    .recovery > p { flex-basis: 24ch; }
    .usage { order: 1; }
    .remaining { order: 2; }
    .proof-tabs { gap: var(--space-4); }
    .proof-tabs svg, .compose svg { display: none; }
    table, tbody { display: block; }
    thead { position: absolute; clip-path: inset(50%); height: 1px; overflow: hidden; }
    tr { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: center; gap: 2px var(--space-2); padding: var(--space-2) var(--inset); border-bottom: 1px solid var(--line); }
    td, td:first-child, td:last-child { padding: 0; border: 0; }
    td:first-child { grid-area: 1 / 2; }
    td:nth-child(2) { min-inline-size: 0; }
    td:nth-child(3), td:last-child { grid-column: 1 / -1; }
    .compose { flex-basis: 100%; order: -2; }
    .hint { flex: 1 1 100px; order: -1; }
    .actions { padding-block: var(--space-3); }
  }
</style>
