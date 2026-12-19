<script lang="ts">
  import { onMount } from 'svelte';
  import { preflightAttachmentImage, sanitizeAttachmentDisplayName } from '../../../../shared/slices/artifacts/attachments.js';
  import DialogShell from '../../../shell/feedback/DialogShell.svelte';

  const { files, repository, onUpload, onCancel }: {
    files: readonly File[]; repository: string; onUpload: (files: File[]) => void; onCancel: () => void;
  } = $props();
  type Preview = { file: File; label: string; url: string; state: 'reading' | 'ready' | 'invalid' };
  let rows = $state<Preview[]>([]);
  const ready = $derived(rows.length > 0 && rows.every((item) => item.state === 'ready'));

  async function preview(row: Preview) {
    try {
      const bytes = await row.file.arrayBuffer();
      if (!rows.includes(row)) return;
      preflightAttachmentImage(new Uint8Array(bytes), row.file.type);
      row.url = URL.createObjectURL(row.file);
    } catch {
      row.state = 'invalid';
    }
  }

  function remove(row: Preview) {
    if (row.url) URL.revokeObjectURL(row.url);
    rows = rows.filter((item) => item !== row);
    if (!rows.length) onCancel();
  }

  onMount(() => {
    rows = files.map((file, index) => ({
      file, label: `${index + 1}. ${sanitizeAttachmentDisplayName(file.name)}`, url: '', state: 'reading',
    }));
    for (const row of rows) void preview(row);
    return () => {
      for (const row of rows) if (row.url) URL.revokeObjectURL(row.url);
      rows = [];
    };
  });
</script>

<DialogShell open title="Review screenshots" width="640px" onClose={onCancel}>
  <div class="review">
    <p>Upload to the artifact branch of <strong><bdi>{repository}</bdi></strong>?</p>
    <p>Repository readers can see these images before you publish the issue.</p>
    {#each rows as row (row.label)}
      <div class="file">
        {#if row.url && row.state !== 'invalid'}
          <img src={row.url} alt={row.label} onload={() => { row.state = 'ready'; }} onerror={() => { row.state = 'invalid'; }} />
        {/if}
        <div>
          <strong><bdi>{row.label}</bdi></strong>
          <span class="muted" data-numeric>{Math.ceil(row.file.size / 1024)} KiB</span>
          {#if row.state === 'reading'}<span>Checking image…</span>
          {:else if row.state === 'invalid'}<p role="alert">Cannot preview this image. Remove it to continue.</p>{/if}
        </div>
        <button type="button" aria-label={`Remove ${row.label}`} onclick={() => remove(row)}>Remove</button>
      </div>
    {/each}
  </div>
  {#snippet footer()}
    <button type="button" onclick={onCancel}>Cancel</button>
    <button type="button" class="primary" disabled={!ready} onclick={() => onUpload(rows.map((row) => row.file))}>Upload screenshots</button>
  {/snippet}
</DialogShell>

<style>
  .review { display: grid; gap: var(--space-2); padding: var(--space-4); overflow-wrap: anywhere; }
  p { margin: 0; }
  .file { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-3); padding-block: var(--space-2); border-top: 1px solid var(--line); }
  .file div { display: grid; flex: 1 1 10rem; min-inline-size: 0; }
  img { inline-size: min(100%, 11rem); max-block-size: 10rem; object-fit: contain; }
  [role="alert"] { color: var(--red-ink); }
</style>
