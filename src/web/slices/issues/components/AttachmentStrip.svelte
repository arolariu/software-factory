<script lang="ts">
  import { tick } from 'svelte';
  import ScreenshotReview from './ScreenshotReview.svelte';
  import {
    preflightAttachmentImage,
    sanitizeAttachmentDisplayName,
    type AttachmentUploadResponse,
  } from '../../../../shared/slices/artifacts/attachments.js';
  import type { ConnectionItemDto } from '../../../../shared/slices/repositories/schemas.js';
  import { trackAction } from '../../../shell/telemetry/actions.js';
  import ImageLightbox from '../../../shell/ui/ImageLightbox.svelte';
  import { bytesToBase64 } from '../../../shell/ui/base64.js';
  import { isPreviewImage } from '../../../shell/ui/markdown.js';
  import { COMPOSER_BODY_MAX_LENGTH } from '../constants.js';
  import {
    fetchCsrfToken,
    postAttachmentCancelWithCsrf,
    postAttachmentRecheckWithCsrf,
    postAttachmentUploadWithCsrf,
  } from '../api.js';
  import {
    attachmentUploadErrorMessage,
    buildAttachmentRecoveryEntry,
    errorCode,
    extractExistingEffectId,
    imageMarkdown,
    prevalidateAttachmentSelection,
  } from '../model.js';
  import type {
    AttachmentRecovery,
    ComposerDraftState,
  } from '../types.js';

  interface Props {
    uid: string;
    selectedCreateConn: ConnectionItemDto | null;
    lifetime: AbortSignal;
    aiBusy: boolean;
    bodyPreview: boolean;
    referencedReceipts: readonly AttachmentUploadResponse[];
    getSelection: () => { start: number; end: number };
    restoreSelection: (range: { start: number; end: number }) => void;
    composer: ComposerDraftState;
    attachmentError: string;
    attachmentStatus: string;
  }

  let {
    uid,
    selectedCreateConn,
    lifetime,
    aiBusy,
    bodyPreview,
    referencedReceipts,
    getSelection,
    restoreSelection,
    composer = $bindable(),
    attachmentError = $bindable(),
    attachmentStatus = $bindable(),
  }: Props = $props();

  let fileInput = $state<HTMLInputElement>();
  let alt = $state<Record<string, string>>({});
  let viewing = $state<number | null>(null);
  const images = $derived(composer.receipts.filter((item) => isPreviewImage(item.previewUrl))
    .map((item) => ({ url: item.previewUrl, alt: item.displayName })));
  let pickerSelection = { start: 0, end: 0 };
  const recoveryDisabled = $derived(aiBusy || composer.createBusy || composer.uploadsPending > 0);
  const current = (batch: string, connection: string) =>
    !lifetime.aborted && batch === composer.batch && connection === composer.connectionId;

  function insert(receipt: AttachmentUploadResponse) {
    if (recoveryDisabled || bodyPreview || composer.connectionId !== selectedCreateConn?.id) return;
    const markdown = imageMarkdown(alt[receipt.id] ?? '', receipt.url);
    if (composer.body.length + markdown.length > COMPOSER_BODY_MAX_LENGTH) {
      attachmentError = 'The image link does not fit. Shorten the description and insert it again.';
      return;
    }
    const { start } = getSelection();
    composer.body = composer.body.slice(0, start) + markdown + composer.body.slice(start);
    attachmentError = '';
  }

  function confirmUpload(id: string, receipt: AttachmentUploadResponse, placeholder?: string) {
    const row = composer.uploads.find((item) => item.id === id);
    if (!row) return;
    row.state = 'uploaded';
    row.receiptId = receipt.id;
    composer.receipts = [...composer.receipts, receipt];
    if (!placeholder || !composer.body.includes(placeholder)) return;
    const next = composer.body.replace(placeholder, () => imageMarkdown('screenshot', receipt.url));
    if (next.length <= COMPOSER_BODY_MAX_LENGTH) composer.body = next;
    else {
      composer.body = composer.body.replace(placeholder, '');
      attachmentError = 'Screenshot uploaded. Shorten the description before inserting the image.';
    }
  }

  const destination = $derived({ id: selectedCreateConn?.id, repo: selectedCreateConn?.repoId, batch: composer.batch });
  let review = $state.raw<{ files: File[]; target: typeof destination; body: string; range: ReturnType<typeof getSelection> }>();
  $effect.pre(() => { if (review && review.target !== destination) review = undefined; });

  function validate(connectionId: string, candidates: File[]) {
    const check = prevalidateAttachmentSelection({
      connectionId,
      attachmentConnectionId: composer.connectionId,
      uploadsPending: composer.uploadsPending,
      referencedReceiptsCount: referencedReceipts.length,
      recoveriesCount: composer.recoveries.length,
      receiptsCount: composer.receipts.length,
      candidates,
    });
    if (!check.ok) {
      attachmentError = check.error;
      return;
    }
    return check;
  }

  export function reviewFiles(files: FileList) {
    if (!selectedCreateConn || review || lifetime.aborted || aiBusy || composer.createBusy || !files.length) return;
    const candidates = Array.from(files);
    if (!validate(selectedCreateConn.id, candidates)) return;
    attachmentError = '';
    review = { files: candidates, target: destination, body: composer.body, range: getSelection() };
  }

  async function finishReview(files?: File[]) {
    const pending = review;
    review = undefined;
    if (!pending || lifetime.aborted || pending.target !== destination) return;
    if (files) {
      if (pending.body !== composer.body || bodyPreview || aiBusy || composer.createBusy) {
        attachmentError = 'The editor or description changed. Review the screenshots again.';
        return;
      }
      uploadFiles(files, pending.range);
    } else {
      await tick();
      if (!lifetime.aborted && pending.target === destination) restoreSelection(pending.range);
    }
  }

  export function uploadFiles(files: FileList | File[], range = getSelection()): void {
    const conn = selectedCreateConn;
    if (!conn || lifetime.aborted || aiBusy || composer.createBusy || !files.length) return;
    const candidates = Array.from(files);
    const check = validate(conn.id, candidates);
    if (!check) return;
    if (check.resetBatch) {
      composer.receipts = [];
      composer.uploads = [];
      composer.batch = crypto.randomUUID();
    }
    attachmentError = '';
    const batch = composer.batch;
    composer.connectionId = conn.id;
    const entries = candidates.map((file) => ({ file, id: crypto.randomUUID() }));
    const placeholders = entries.map(({ id }) => `<!-- screenshot-upload-${id} -->`).join('');
    if (composer.body.length + placeholders.length > COMPOSER_BODY_MAX_LENGTH) {
      attachmentError = 'Shorten the description before attaching screenshots.';
      return;
    }
    for (const { file, id } of entries) {
      composer.uploads.push({ id, name: sanitizeAttachmentDisplayName(file.name), state: 'uploading' });
    }
    composer.body = composer.body.slice(0, range.start) + placeholders + composer.body.slice(range.start);
    composer.uploadsPending += entries.length;
    attachmentStatus = 'Uploading screenshots…';
    for (const { file, id } of entries) void uploadFile(file, id, conn.id, batch);
  }

  async function uploadFile(file: File, id: string, connectionId: string, batch: string): Promise<void> {
    const placeholder = `<!-- screenshot-upload-${id} -->`;
    let command: AttachmentRecovery | undefined;
    try {
      const receipt = await trackAction('ui.action.work.attachment_upload', {
        'ui.component': 'IssuesPage',
        'connection.id': connectionId,
      }, async (ctx) => {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const { mimeType } = preflightAttachmentImage(bytes, file.type);
        const contentBase64 = bytesToBase64(bytes);
        const csrfToken = await fetchCsrfToken(lifetime, ctx);
        if (!current(batch, connectionId)) throw new DOMException('Draft changed', 'AbortError');
        command = {
          id, connectionId, batch, displayName: sanitizeAttachmentDisplayName(file.name),
          mimeType, contentBase64, busy: false,
        };
        return postAttachmentUploadWithCsrf(
          connectionId,
          csrfToken,
          {
            requestId: id,
            batchId: batch,
            displayName: command.displayName,
            mimeType,
            contentBase64: command.contentBase64,
          },
          lifetime,
          ctx,
        );
      });
      if (current(batch, connectionId)) confirmUpload(id, receipt, placeholder);
    } catch (error) {
      if (!current(batch, connectionId)) return;
      composer.body = composer.body.replace(placeholder, '');
      const recovery = buildAttachmentRecoveryEntry(command, error);
      const row = composer.uploads.find((item) => item.id === id);
      if (row) row.state = recovery ? 'uncertain' : 'failed';
      if (recovery) composer.recoveries = [...composer.recoveries, recovery];
      attachmentError = attachmentUploadErrorMessage(error);
    } finally {
      if (current(batch, connectionId)) {
        composer.uploadsPending -= 1;
        if (!composer.uploadsPending) attachmentStatus = attachmentError ? '' : 'Screenshot uploaded.';
      }
    }
  }

  async function recoverUpload(item: AttachmentRecovery, cancel = false): Promise<void> {
    const valid = () => current(item.batch, item.connectionId);
    if (item.busy || recoveryDisabled || !valid() || item.connectionId !== selectedCreateConn?.id) return;
    item.busy = true;
    composer.uploadsPending += 1;
    attachmentError = '';
    attachmentStatus = cancel ? 'Cancelling screenshot upload…' : 'Rechecking screenshot upload…';
    const placeholder = `<!-- screenshot-upload-${item.id} -->`;
    if (!cancel) {
      const { start } = getSelection();
      composer.body = composer.body.slice(0, start) + placeholder + composer.body.slice(start);
    }
    try {
      await trackAction(
        cancel ? 'ui.action.work.attachment_cancel' : 'ui.action.work.attachment_recheck',
        { 'ui.component': 'IssuesPage', 'connection.id': item.connectionId },
        async (ctx) => {
          const csrfToken = await fetchCsrfToken(lifetime, ctx);
          if (!valid()) return;
          if (cancel && item.effectId) {
            await postAttachmentCancelWithCsrf(item.connectionId, item.effectId, csrfToken, lifetime, ctx);
            if (!valid()) return;
            try {
              const receipt = await postAttachmentRecheckWithCsrf(
                item.connectionId, item.effectId, csrfToken, lifetime, ctx,
              );
              if (valid()) confirmUpload(item.id, receipt);
            } catch (error) {
              if (errorCode(error) !== 'ATTACHMENT_ABANDONED') throw error;
              if (valid()) composer.uploads = composer.uploads.filter((row) => row.id !== item.id);
            }
          } else {
            let receipt: AttachmentUploadResponse | undefined;
            if (item.effectId) {
              try {
                receipt = await postAttachmentRecheckWithCsrf(
                  item.connectionId, item.effectId, csrfToken, lifetime, ctx,
                );
              } catch (error) {
                if (errorCode(error) !== 'ATTACHMENT_RETRYABLE') throw error;
              }
            }
            if (!receipt) {
              if (!valid()) return;
              receipt = await postAttachmentUploadWithCsrf(
                item.connectionId,
                csrfToken,
                {
                  requestId: item.id,
                  batchId: item.batch,
                  displayName: item.displayName,
                  mimeType: item.mimeType,
                  contentBase64: item.contentBase64,
                },
                lifetime,
                ctx,
              );
            }
            if (valid()) confirmUpload(item.id, receipt, placeholder);
          }
          if (valid()) composer.recoveries = composer.recoveries.filter((entry) => entry.id !== item.id);
        },
      );
    } catch (error) {
      if (!valid()) return;
      composer.body = composer.body.replace(placeholder, '');
      const existingId = extractExistingEffectId(error);
      if (existingId) item.effectId = existingId;
      attachmentError = 'Screenshot outcome is still uncertain. Recheck or cancel the upload.';
    } finally {
      if (valid()) {
        item.busy = false;
        composer.uploadsPending -= 1;
        const cancelled = cancel && !composer.uploads.some((row) => row.id === item.id);
        attachmentStatus = attachmentError ? '' : cancelled ? 'Screenshot upload cancelled.' : 'Screenshot uploaded.';
      }
    }
  }
</script>

<input bind:this={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden
  onchange={(event) => { const input = event.currentTarget; if (input.files) uploadFiles(input.files, pickerSelection); input.value = ''; }} />
<span id={`${uid}-upload-note`}>Paste or drop to preview first. Attach screenshot uploads directly to the artifact branch. Repository readers can see it before you publish the issue.</span>
{#if review && selectedCreateConn && review.target === destination}
  <ScreenshotReview files={review.files} repository={selectedCreateConn.name}
    onUpload={(files) => void finishReview(files)} onCancel={() => void finishReview()} />
{/if}
<button type="button" aria-describedby={`${uid}-upload-note`} disabled={aiBusy || composer.createBusy || bodyPreview}
  onclick={() => { pickerSelection = getSelection(); fileInput?.click(); }}>Attach screenshot</button>
{#if images.length}
  <button type="button" aria-haspopup="dialog" onclick={() => { viewing = 0; }}>View screenshots ({images.length})</button>
  {#if viewing !== null}<ImageLightbox {images} bind:index={viewing} />{/if}
{/if}
{#if attachmentStatus}<p role="status">{attachmentStatus}</p>{/if}
{#if attachmentError}<p class="notice" role="alert">{attachmentError}</p>{/if}
{#if composer.uploads.length && composer.connectionId === selectedCreateConn?.id}
  <ol aria-label="Screenshot uploads">
    {#each composer.uploads as row, index (row.id)}
      {@const receipt = composer.receipts.find((item) => item.id === row.receiptId)}
      {@const recovery = composer.recoveries.find((item) => item.id === row.id)}
      {@const label = `${index + 1}. ${row.name}`}
      <li data-upload-state={row.state} aria-label={label}>
        <strong id={`${uid}-upload-${row.id}`}><bdi>{label}</bdi></strong>
        {#if receipt}
          {#if referencedReceipts.some((item) => item.id === receipt.id)}
            <span>In description</span>
          {:else}
            <span>Uploaded only</span>
            <input aria-label={`Alt text for ${label}`} placeholder="Alt text" bind:value={alt[receipt.id]} />
            <button type="button" disabled={recoveryDisabled || bodyPreview} onclick={() => insert(receipt)}>Insert screenshot</button>
          {/if}
        {:else if recovery}
          <span>Screenshot upload needs recovery.</span>
          <button type="button" aria-describedby={`${uid}-upload-${row.id}`} disabled={recoveryDisabled} onclick={() => void recoverUpload(recovery)}>Recheck screenshot</button>
          {#if recovery.effectId}
            <button type="button" aria-describedby={`${uid}-upload-${row.id}`} disabled={recoveryDisabled} onclick={() => void recoverUpload(recovery, true)}>Cancel screenshot upload</button>
          {/if}
        {:else if row.state === 'failed'}
          <span>Failed. Choose the file again to retry.</span>
          <button type="button" onclick={() => { composer.uploads = composer.uploads.filter((item) => item.id !== row.id); }}>Dismiss</button>
        {:else}<span>Uploading…</span>{/if}
      </li>
    {/each}
  </ol>
  <span class="muted">Removing an image from the description does not delete it from the repository.</span>
{/if}

<style>
  ol { padding: 0; margin: 0; list-style: none; }
  li { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding-block: var(--space-2); border-bottom: 1px solid var(--line); }
  input { min-inline-size: 0; max-inline-size: 100%; }
  strong { overflow-wrap: anywhere; }
</style>
