<script lang="ts">
  import type { RunDetailDto } from '../../../../shared/slices/runs/schemas.js';

  type Detail = RunDetailDto;
  let { detail, busy, pending, readonly = false, guidance = $bindable(''), onretry }: {
    detail: Detail;
    busy: boolean;
    pending: boolean;
    readonly?: boolean;
    guidance?: string;
    onretry: (guidance: string, accepted: () => void) => void;
  } = $props();

  const uid = $props.id();
  let open = $state(false);
  const available = $derived(
    !readonly && detail.run.state === 'needs_attention' && detail.attention?.code.startsWith('CONFLICT_')
    && detail.pull !== null && detail.actions.retryConflicts?.available === true,
  );

  function cancel() {
    open = false;
    guidance = '';
  }

  function submit(event: SubmitEvent) {
    event.preventDefault();
    if (readonly || (!available && !pending) || busy) return;
    onretry(guidance.trim(), cancel);
  }
</script>

{#if available || (pending && !readonly) || (detail.conflictAttempts?.length ?? 0) > 0}
  <section class="conflict-recovery" aria-label="Conflict resolution">
    {#if available || (pending && !readonly)}
      <h3>Conflict resolution needs attention</h3>
      <p>{detail.attention?.note || 'Conflict resolution did not finish. You can re-launch it with additional instructions.'}</p>
      {#if open || pending || guidance}
        {#if pending}<p>The re-launch was not confirmed. Retry the same request before starting another.</p>{/if}
        <form onsubmit={submit}>
          <label for={`${uid}-guidance`}>Additional context for Copilot <span>(optional)</span></label>
          <textarea id={`${uid}-guidance`} rows="2" maxlength="4000" bind:value={guidance} disabled={busy || pending}
            placeholder="Tell Copilot what to do differently when resolving conflicts…"></textarea>
          <div class="buttons">
            <button type="submit" class="primary" disabled={busy}>Re-launch conflict resolution</button>
            <button type="button" onclick={cancel} disabled={busy || pending}>Cancel</button>
          </div>
        </form>
      {:else}
        <button type="button" onclick={() => { open = true; }} disabled={busy}>Re-launch with instructions</button>
      {/if}
    {/if}
    {#if detail.conflictAttempts?.length}
      <h3>Conflict resolution attempts</h3>
      <ol>
        {#each detail.conflictAttempts as attempt (attempt.attempt)}
          <li>
            <strong>{`Attempt ${attempt.attempt} · ${attempt.trigger === 'owner' ? 'Owner re-launch' : 'Automatic'} · ${attempt.outcome ?? attempt.state}`}</strong>
            <p>{`Merger model: ${attempt.mergerModel}`}{#if attempt.observedModel}{` · Observed model: ${attempt.observedModel}`}{/if}</p>
            {#if attempt.guidance}<p class="guidance">{`Instructions: ${attempt.guidance}`}</p>{/if}
            {#if attempt.problemNote}<p>{attempt.problemNote}</p>{:else if attempt.problemCode}<p>{attempt.problemCode}</p>{/if}
          </li>
        {/each}
      </ol>
    {/if}
  </section>
{/if}

<style>
  .conflict-recovery { padding: .75rem; border: 1px solid var(--stroke); border-radius: var(--radius); }
  h3 { margin: 0 0 .5rem; }
  p { margin: .35rem 0; }
  form { display: grid; gap: .5rem; }
  textarea { width: 100%; }
  .buttons { display: flex; flex-wrap: wrap; gap: .5rem; }
  ol { padding-left: 1.5rem; }
  li + li { margin-top: .75rem; }
  .guidance { white-space: pre-wrap; overflow-wrap: anywhere; }
</style>
