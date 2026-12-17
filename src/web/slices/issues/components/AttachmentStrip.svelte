<script lang="ts">
  import {
    preflightAttachmentImage,
    sanitizeAttachmentDisplayName,
    type AttachmentUploadResponse,
  } from '../../../../shared/slices/artifacts/attachments.js';
  import { trackAction } from '../../../shell/telemetry/actions.js';
  import ImageLightbox from '../../../shell/ui/ImageLightbox.svelte';
  import { isPreviewImage } from '../../../shell/ui/markdown.js';
  import type { Connection } from '../../workbench/scope-sync.js';
  import {
    encodeBytesBase64,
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
    prevalidateAttachmentSelection,
  } from '../model.js';
  import type {
    AttachmentRecovery,
    ComposerDraftState,
  } from '../types.js';

  interface Props {
    uid: string;
    selectedCreateConn: Connection | null;
    lifetime: AbortSignal;
    aiBusy: boolean;
    bodyPreview: boolean;
    referencedReceiptsCount: number;
    getSelection: () => { start: number; end: number };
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
    referencedReceiptsCount,
    getSelection,
    composer = $bindable(),
    attachmentError = $bindable(),
    attachmentStatus = $bindable(),
  }: Props = $props();

  let fileInput = $state<HTMLInputElement>();
  let viewing = $state<number | null>(null);
  const images = $derived(composer.receipts.filter((item) => isPreviewImage(item.previewUrl))
    .map((item) => ({ url: item.previewUrl, alt: item.displayName })));
  let pickerSelection = { start: 0, end: 0 };
  const recoveryDisabled = $derived(aiBusy || composer.createBusy || composer.uploadsPending > 0);

  /** Validates selected image files, inserts upload placeholders at `range`, and uploads them to the artifact branch. */
  export function uploadFiles(files: FileList | File[], range = getSelection()): void {
    const conn = selectedCreateConn;
    if (!conn || aiBusy || composer.createBusy || !files.length) return;
    const candidates = Array.from(files);
    const check = prevalidateAttachmentSelection({
      connectionId: conn.id,
      attachmentConnectionId: composer.connectionId,
      uploadsPending: composer.uploadsPending,
      referencedReceiptsCount,
      recoveriesCount: composer.recoveries.length,
      receiptsCount: composer.receipts.length,
      candidates,
    });
    if (!check.ok) {
      attachmentError = check.error;
      return;
    }
    if (check.resetBatch) {
      composer.receipts = [];
      composer.batch = crypto.randomUUID();
    }
    attachmentError = '';
    const batch = composer.batch;
    composer.connectionId = conn.id;
    const entries = candidates.map((file) => ({ file, id: crypto.randomUUID() }));
    const placeholders = entries.map(({ id }) => `<!-- screenshot-upload-${id} -->`).join('');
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
        const contentBase64 = encodeBytesBase64(bytes);
        const csrfToken = await fetchCsrfToken(lifetime, ctx);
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
      if (composer.batch !== batch) return;
      composer.receipts = [...composer.receipts, receipt];
      composer.body = composer.body.replace(placeholder, `![screenshot](${receipt.url})`);
    } catch (error) {
      if (composer.batch !== batch) return;
      composer.body = composer.body.replace(placeholder, '');
      const recovery = buildAttachmentRecoveryEntry(command, error);
      if (recovery) composer.recoveries = [...composer.recoveries, recovery];
      attachmentError = attachmentUploadErrorMessage(error);
    } finally {
      if (composer.batch === batch) {
        composer.uploadsPending -= 1;
        if (!composer.uploadsPending) attachmentStatus = attachmentError ? '' : 'Screenshot uploaded.';
      }
    }
  }

  async function recoverUpload(item: AttachmentRecovery, cancel = false): Promise<void> {
    if (item.busy || recoveryDisabled) return;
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
          if (cancel && item.effectId) {
            await postAttachmentCancelWithCsrf(item.connectionId, item.effectId, csrfToken, lifetime, ctx);
            try {
              const receipt = await postAttachmentRecheckWithCsrf(
                item.connectionId, item.effectId, csrfToken, lifetime, ctx,
              );
              composer.receipts = [...composer.receipts, receipt];
            } catch (error) {
              if (errorCode(error) !== 'ATTACHMENT_ABANDONED') throw error;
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
            composer.receipts = [...composer.receipts, receipt];
            composer.body = composer.body.replace(placeholder, `![screenshot](${receipt.url})`);
          }
          composer.recoveries = composer.recoveries.filter((entry) => entry.id !== item.id);
        },
      );
    } catch (error) {
      composer.body = composer.body.replace(placeholder, '');
      const existingId = extractExistingEffectId(error);
      if (existingId) item.effectId = existingId;
      attachmentError = 'Screenshot outcome is still uncertain. Recheck or cancel the upload.';
    } finally {
      item.busy = false;
      composer.uploadsPending -= 1;
      attachmentStatus = attachmentError ? '' : cancel ? 'Screenshot upload cancelled.' : 'Screenshot uploaded.';
    }
  }
</script>

<input bind:this={fileInput} type="file" accept="image/png,image/jpeg,image/gif,image/webp" multiple hidden
  onchange={(event) => { const input = event.currentTarget; if (input.files) uploadFiles(input.files, pickerSelection); input.value = ''; }} />
<span id={`${uid}-upload-note`}>Pasting, dropping or attaching a screenshot uploads it to the artifact branch. Repository readers can see it before you publish the issue.</span>
<button type="button" aria-describedby={`${uid}-upload-note`} disabled={aiBusy || composer.createBusy || bodyPreview}
  onclick={() => { pickerSelection = getSelection(); fileInput?.click(); }}>Attach screenshot</button>
{#if images.length}
  <button type="button" aria-haspopup="dialog" onclick={() => { viewing = 0; }}>View screenshots ({images.length})</button>
  {#if viewing !== null}<ImageLightbox {images} bind:index={viewing} />{/if}
{/if}
{#if attachmentStatus}<p role="status">{attachmentStatus}</p>{/if}
{#if attachmentError}<p class="notice" role="alert">{attachmentError}</p>{/if}
{#each composer.recoveries as recovery (recovery.id)}
  <div>
    <span>Screenshot upload needs recovery.</span>
    <button type="button" disabled={recoveryDisabled} onclick={() => void recoverUpload(recovery)}>Recheck screenshot</button>
    {#if recovery.effectId}
      <button type="button" disabled={recoveryDisabled} onclick={() => void recoverUpload(recovery, true)}>Cancel screenshot upload</button>
    {/if}
  </div>
{/each}
