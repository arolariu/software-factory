<script lang="ts">
  import { icons } from '../../../shell/ui/icons.js';
  import CopyButton from '../../../shell/ui/CopyButton.svelte';
  import GlossaryTerm from '../../../shell/ui/GlossaryTerm.svelte';
  import { preferences } from '../../../shell/ui/preferences.svelte.js';
  import { tooltip } from '../../../shell/ui/tooltip.svelte.js';
  import StatusChip from '../../../shell/ui/StatusChip.svelte';
  import { mergeHeadSha, mergeSummaryText, pendingCopy, runMergeLabel, type LivePull } from '../model.js';
  import type { MergeMethod } from '../../../../shared/slices/runs/constants.js';
  import type { PendingItemDto, RunDetailDto } from '../../../../shared/slices/runs/schemas.js';

  let {
    uid,
    item,
    detail,
    livePull,
    mirrored,
    busy,
    mergeMethod = $bindable<MergeMethod>('squash'),
    confirming = $bindable<'stop' | 'reject' | 'merge' | null>(null),
    confirmMergeSha = $bindable(''),
    onOpenMergeConfirm,
    onConfirmMerge,
  }: {
    uid: string;
    item: PendingItemDto;
    detail: RunDetailDto;
    livePull: LivePull | null;
    mirrored: boolean;
    busy: boolean;
    mergeMethod?: MergeMethod;
    confirming?: 'stop' | 'reject' | 'merge' | null;
    confirmMergeSha?: string;
    onOpenMergeConfirm: (headSha: string) => void;
    onConfirmMerge: () => void;
  } = $props();

  const pull = $derived(detail.pull!);
  const local = $derived(detail.localGit);
  const mergeSha = $derived(mergeHeadSha(detail, livePull));
</script>

<article id={`pending-${item.id}`} class="sheet pending-card roomy" data-kind="decision">
  <div class="pending-top">
    <div>
      <StatusChip
        status={{
          family: 'decision',
          label: `${runMergeLabel(detail, livePull)} · PR #${pull.number}`,
        }}
      />
      <p class="plan-summary">{livePull ? livePull.title : `Pull request #${pull.number}`}</p>
    </div>
    {#if !local}
    <a class="control-link" href={pull.url} target="_blank" rel="noreferrer">
      <span>Open on GitHub</span>
      <svg class="ext-icon" aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.external} /></svg>
    </a>
    {/if}
  </div>
  <p class="consequence muted">
    {#if local}
      No hosted checks. Merge in Git or confirm a merge commit here. The target
      <code>{local.targetRef}</code> must not be checked out in any worktree.
      {#if !mergeSha}Refresh and review the complete comparison before merging.{/if}
    {:else}
      {livePull ? mergeSummaryText(livePull) : pendingCopy(item, detail.attention?.note ?? null)}
    {/if}
  </p>
  {#if !mirrored && detail.actions.merge?.available && mergeSha}
    {#if confirming === 'merge' && confirmMergeSha === mergeSha}
      <div class="inline-confirm">
        <p {@attach tooltip(confirmMergeSha)}>{local
          ? `Merge ${confirmMergeSha.slice(0, 8)} into ${local.targetRef} at ${livePull?.baseSha?.slice(0, 8)}? The issue stays open.`
          : `Merge PR #${pull.number} at ${confirmMergeSha.slice(0, 7)} using ${mergeMethod}?`}</p>
        {#if livePull && !local}
          <span>{livePull.draft ? 'Mark the draft ready and merge into' : 'Merge into'} <code>{livePull.baseRef}</code>.</span>
        {/if}
        <div class="inline-actions">
          <GlossaryTerm term="reviewed_head" />
          <CopyButton text={confirmMergeSha} label="Copy reviewed head" quiet />
        </div>
        <div class="inline-actions">
          <button type="button" class="primary" onclick={onConfirmMerge} disabled={busy}>Confirm merge</button>
          <button
            type="button"
            onclick={() => {
              confirming = null;
              confirmMergeSha = '';
            }}
            disabled={busy}
          >Cancel</button>
        </div>
      </div>
    {:else}
      <div class="inline-actions">
        {#if !local}
          <label class="sr-only" for={`${uid}-merge-method`}>Merge method</label>
          <select id={`${uid}-merge-method`} bind:value={mergeMethod} disabled={busy}
            onchange={(event) => {
              const method = event.currentTarget.value;
              if (method === 'squash' || method === 'merge' || method === 'rebase') preferences.setMergeMethod(detail.meta?.repoId ?? null, method);
            }}>
            <option value="squash">Squash and merge</option>
            <option value="merge">Create a merge commit</option>
            <option value="rebase">Rebase and merge</option>
          </select>
        {/if}
        <button
          type="button"
          class="primary"
          onclick={() => onOpenMergeConfirm(mergeSha)}
          disabled={busy}
        >Merge pull request</button>
      </div>
    {/if}
  {/if}
</article>

<style>
  .sr-only { position: absolute; inline-size: 1px; block-size: 1px; overflow: hidden; clip-path: inset(50%); white-space: nowrap; }
  .ext-icon { inline-size: 13px; block-size: 13px; }
  .inline-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .pending-card {
    display: grid;
    grid-template-columns: minmax(0, 1fr);
    justify-content: stretch;
    gap: var(--space-3) var(--space-4);
    padding: var(--space-3) var(--space-4);
    background: var(--amber-fill);
    border-color: var(--amber-mark);
  }
  .pending-top { display: flex; flex-wrap: wrap; align-items: flex-start; justify-content: space-between; gap: var(--space-3); }
  .plan-summary { margin: var(--space-2) 0 0; font-weight: 600; color: var(--ink); }
  .consequence { margin: 0; font-size: var(--text-label); }
  .inline-confirm { display: grid; gap: var(--space-2); }
  .inline-confirm p { margin: 0; color: var(--red-ink); font-weight: 600; }
</style>
