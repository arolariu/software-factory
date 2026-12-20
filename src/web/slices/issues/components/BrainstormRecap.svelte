<script lang="ts">
  import { onMount } from 'svelte';
  import type { BrainstormDetailDto, BrainstormPost, BrainstormRoundDto } from '../../../../shared/slices/issues/brainstorm.js';
  import { accessProblem, problemCode } from '../../../shell/http/client.js';
  import MarkdownPreview from '../../../shell/ui/MarkdownPreview.svelte';
  import { boardProblem, readRounds } from '../brainstorm-api.js';

  let { board, connectionId, version = $bindable(), onShow, onLost }: {
    board: BrainstormDetailDto; connectionId: string; version: number | undefined;
    onShow: (post: BrainstormPost) => void; onLost: (problem: unknown) => void;
  } = $props();
  const request = new AbortController();
  let items = $state.raw<BrainstormRoundDto[]>([]);
  let next = $state<number | null>(null);
  let busy = $state(false), error = $state('');
  const item = $derived(items.find(r => r.current.version === version) ?? items[0]);
  const goal = $derived(board.posts.find(p => p.kind === 'idea'));
  const guidance = $derived(board.posts.find(p => p.kind === 'guidance' && p.sequence === item?.guidanceSequence));
  const proposals = $derived(new Map(board.posts.filter(p => p.round === item?.round && p.kind === 'proposal')
    .map(p => [p.peer, p])));

  async function load(more = false) {
    if (busy) return;
    busy = true;
    error = '';
    try {
      const page = await readRounds(connectionId, board.id, more ? next : null, request.signal);
      if (request.signal.aborted) return;
      if (!more && version && !page.items.some(r => r.current.version === version)) {
        const older = await readRounds(connectionId, board.id, version + 1, request.signal);
        if (request.signal.aborted) return;
        const target = older.items.find(r => r.current.version === version);
        if (!target) {
          error = 'This recap is no longer available. Reopen the session to check its saved history.';
          return;
        }
        if (page.nextCursor === version + 1) {
          page.items.push(...older.items);
          page.nextCursor = older.nextCursor;
        } else page.items.push(target);
      }
      const loaded = new Set(items.map(r => r.current.version));
      items = more ? [...items, ...page.items.filter(r => !loaded.has(r.current.version))]
        .sort((a, b) => b.current.version - a.current.version) : page.items;
      next = page.nextCursor;
    } catch (problem) {
      if (request.signal.aborted) return;
      if (accessProblem(problem) || problemCode(problem) === 'NOT_FOUND') onLost(problem);
      else error = boardProblem(problemCode(problem));
    } finally { busy = false; }
  }
  onMount(() => {
    void load();
    return () => request.abort();
  });
</script>

<div class="history">
  <div class="choices" role="group" aria-label="Saved rounds">
    {#each items as round (round.current.version)}
      <button type="button" aria-pressed={item === round} onclick={() => version = round.current.version}>
        {`Round ${round.round} · v${round.current.version}`}
      </button>
    {/each}
    {#if next}<button type="button" disabled={busy} onclick={() => void load(true)}>Older rounds</button>{/if}
  </div>
  {#if error}
    <p role="alert">{error}</p>
    <button type="button" onclick={() => void load(!!items.length)}>Retry</button>
  {:else if busy}<p role="status">Reading saved rounds…</p>{/if}
  {#if item}
    {@const agreed = item.votes.filter(v => v.verdict === 'agree').length}
    {@const actionable = board.state === 'paused' && item.round === board.round && item.guidanceSequence === board.guidanceSequence}
    <div class="recap">
      <strong>{`Round ${item.round} recap · ${item.basis === 'idea' ? 'Idea verdicts' : 'Earlier draft review'}`}</strong>
      <span>{`${agreed} of ${board.roster.length} agree`}</span>
      {#if goal}<p><strong>Goal:</strong> {goal.text}</p>{/if}
      {#if guidance}<p><strong>Latest guidance:</strong> {guidance.text}</p>{/if}
      <p>{item.current.summary}</p>
    </div>
    {#each board.roster as member (member.peer)}
      {@const proposal = proposals.get(member.peer)}
      {@const vote = item.votes.find(v => v.peer === member.peer)}
      {@const verdict = vote ? vote.verdict === 'agree' ? 'Agreed' : 'Objected' : 'No verdict'}
      <article>
        <strong>{`Agent ${member.peer} · ${member.model} · ${verdict}`}</strong>
        {#if proposal}
          <p>{proposal.text}</p>
          <button type="button" class="quiet-action" onclick={() => onShow(proposal)}>Show in log</button>
        {/if}
        {#if vote}<p class:blocked={actionable && vote.verdict === 'object'}>{vote.explanation}</p>{/if}
      </article>
    {/each}
    <h3>{`Saved work item v${item.current.version} · ${item.current.title}`}</h3>
    <p>Labels: {item.current.labels.join(', ') || 'None'}</p>
    <MarkdownPreview markdown={item.current.body} />
  {:else if !busy && !error}
    <p>Recaps appear here when a round finishes.</p>
  {/if}
</div>

<style>
  .history { display: grid; gap: var(--space-3); min-inline-size: 0; overflow-wrap: anywhere; }
  .choices, .recap { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .choices [aria-pressed='true'] { color: var(--action); background: var(--selection); border-color: var(--action); }
  .recap { background: var(--quiet); padding: var(--space-4); justify-content: space-between; }
  .recap p { flex-basis: 100%; }
  article { display: grid; grid-template-columns: minmax(0, 1fr) auto; align-items: start; gap: var(--space-2);
    border-block-end: 1px solid var(--line); padding-block-end: var(--space-3); }
  article strong, .blocked, article p:last-child { grid-column: 1 / -1; }
  p, h3 { margin: 0; }
  p { white-space: pre-wrap; max-inline-size: 80ch; }
  .blocked { color: var(--amber-ink); background: var(--amber-fill); padding: var(--space-2); }
  @media (max-width: 550px) { article { grid-template-columns: minmax(0, 1fr); } }
</style>
