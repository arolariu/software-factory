<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import type { DraftIssueFieldDto, IssueCreatedDto } from '../../../../shared/slices/issues/schemas.js';
  import { classifyDraftFailure, draftFailureMessage } from '../../../../shared/slices/issues/draft.js';
  import type { RunLaunch as RunLaunchInput } from '../../runs/api.js';
  import { problemCode } from '../../../shell/http/client.js';
  import MarkdownPreview from '../../../shell/ui/MarkdownPreview.svelte';
  import CustomRunDialog from '../../runs/components/CustomRunDialog.svelte';
  import type { Connection } from '../../workbench/scope-sync.js';
  import AiAssistance from '../AiAssistance.svelte';
  import {
    fetchIssueCreateOptions, runTracedFieldDraft, runTracedIssueCreate, runTracedWholeDraft,
  } from '../api.js';
  import ChoicePicker from '../ChoicePicker.svelte';
  import {
    AI_PROGRESS_DELAYS_MS, COMPOSER_DRAFT_BODY_MAX_LENGTH, COMPOSER_TITLE_MAX_LENGTH,
    COMPOSER_WHOLE_DRAFT_MAX_LABELS, DRAFT_PROBLEM_CATEGORIES,
  } from '../constants.js';
  import {
    extractReferencedReceipts, isValidWholeDraftResponse, validateComposerFieldDraftResult,
  } from '../model.js';
  import type { ComposerDraftField, ComposerDraftState, WholeDraftAppliedResult } from '../types.js';
  import AttachmentStrip from './AttachmentStrip.svelte';

  let {
    uid, composer = $bindable(), createTargets, selectedCreateConn, editingKey, composerKey,
    unsafeToLeave, runStartBusy, hasScopedStarts, signedOut, lifetime, queueReady = true,
    onDiscard, onIssueCreated,
  }: {
    uid: string; composer: ComposerDraftState; createTargets: readonly Connection[];
    selectedCreateConn: Connection | null; editingKey: string | null; composerKey: string | null;
    unsafeToLeave: boolean; runStartBusy: boolean; hasScopedStarts: boolean;
    signedOut: boolean; lifetime: AbortSignal; queueReady?: boolean; onDiscard: () => void;
    onIssueCreated: (
      payload: {
        connection: Connection; issue: IssueCreatedDto['issue'];
        description: IssueCreatedDto['description'];
        requestId: string | null; launch: RunLaunchInput | undefined;
      },
      traceContext: Context,
    ) => Promise<void>;
  } = $props();

  let labelOptions = $state<string[] | null>(null);
  let pendingCreate: { key: string; id: string } | undefined;
  let labelOptionsError = $state(false);
  let labelOptionsLoading = $state(false);
  let labelPage = $state(1);
  let labelHasMore = $state(false);
  let labelRetryPage = 1;
  let firstLabelOptions = $state<string[]>([]);
  let rememberedLabels = $state<string[]>([]);
  let labelOptionsRequest = 0;
  let labelOptionsController: AbortController | undefined;
  const knownLabels = $derived([
    ...new Set([...firstLabelOptions, ...(labelOptions ?? []), ...rememberedLabels]),
  ]);
  const validLabels = $derived(selectedCreateConn?.provider === 'local_git' || composer.labels.every((label) => knownLabels.includes(label)));
  let bodyPreview = $state(false);
  let aiBusy = $state(false);
  let aiStage = $state(0);
  let aiRequest = 0;
  let aiController: AbortController | undefined;
  let aiTimers: ReturnType<typeof setTimeout>[] = [];
  let aiNote = $state('');
  let previousDraft = $state<{ title: string; body: string; labels: string[] } | null>(null);
  let fieldBusy = $state<Record<ComposerDraftField, boolean>>({
    title: false,
    description: false,
    labels: false,
  });
  let previousFields = $state<Partial<Record<ComposerDraftField, string | string[]>>>({});
  const anyFieldBusy = $derived(Object.values(fieldBusy).some(Boolean));
  let customRunOpen = $state(false);
  let attachmentError = $state('');
  let attachmentStatus = $state('');
  let bodyInput = $state<HTMLTextAreaElement>();
  let attachmentStrip = $state<AttachmentStrip>();

  const imagePreviews = $derived(
    new Map(composer.receipts.map((receipt) => [receipt.url, receipt.previewUrl])),
  );
  const referencedReceipts = $derived(extractReferencedReceipts(composer.body, composer.receipts));
  const hasDraftInput = $derived(Boolean(composer.prompt.trim() || composer.title.trim() || composer.body.trim()));
  const aiMode = $derived<'generate' | 'enhance'>(
    composer.title.trim() || composer.body.trim() ? 'enhance' : 'generate',
  );
  const fieldContext = $derived({
    title: composer.title.slice(0, COMPOSER_TITLE_MAX_LENGTH),
    body: composer.body.slice(0, COMPOSER_DRAFT_BODY_MAX_LENGTH),
    labels: [...composer.labels],
  });
  const submitDisabled = $derived(
    aiBusy || anyFieldBusy || composer.createBusy || runStartBusy || composer.uploadsPending > 0 ||
    composer.recoveries.length > 0 || !composer.title.trim() || !validLabels,
  );

  function selection() {
    return bodyInput
      ? { start: bodyInput.selectionStart, end: bodyInput.selectionEnd }
      : { start: composer.body.length, end: composer.body.length };
  }

  /** Cancels any in-flight whole-draft AI request and clears its staged progress timers. */
  export function clearAiRequest(): void {
    aiRequest++;
    aiController?.abort();
    aiController = undefined;
    for (const timer of aiTimers) clearTimeout(timer);
    aiTimers = [];
    aiBusy = false;
    aiStage = 0;
  }

  /** Resets transient composer UI banners, undo buffers, and preview toggles when restoring or discarding a draft. */
  export function resetTransientState(): void {
    clearAiRequest();
    previousDraft = null; previousFields = {}; aiNote = ''; composer.createError = '';
    attachmentError = ''; attachmentStatus = ''; customRunOpen = false; bodyPreview = false;
  }

  let activeConnection: string | undefined;
  let fieldConnection: string | undefined;

  async function loadLabelOptions(connectionId: string, page = 1): Promise<void> {
    const ticket = ++labelOptionsRequest;
    labelOptionsController?.abort();
    labelOptionsController = new AbortController();
    const signal = AbortSignal.any([lifetime, labelOptionsController.signal]);
    labelRetryPage = page;
    labelOptionsError = false;
    labelOptionsLoading = true;
    try {
      const result = await fetchIssueCreateOptions(connectionId, page, signal);
      if (ticket === labelOptionsRequest && !signal.aborted) {
        rememberedLabels = [
          ...new Set(
            [...composer.labels, ...(previousFields.labels ?? []), ...(previousDraft?.labels ?? [])].filter(
              (label): label is string => typeof label === 'string' && knownLabels.includes(label),
            ),
          ),
        ];
        labelOptions = result.labels;
        if (page === 1) firstLabelOptions = result.labels;
        labelPage = page;
        labelHasMore = result.hasMore;
      }
    } catch {
      if (ticket === labelOptionsRequest && !signal.aborted) labelOptionsError = true;
    } finally {
      if (ticket === labelOptionsRequest) labelOptionsLoading = false;
    }
  }

  $effect(() => {
    const current = composer.creating ? selectedCreateConn?.id : undefined;
    if (aiBusy && current !== activeConnection) clearAiRequest();
    if (current !== fieldConnection) {
      previousFields = {};
      fieldConnection = current;
      labelOptions = null;
      firstLabelOptions = [];
      rememberedLabels = [];
      labelPage = 1;
      labelHasMore = false;
      if (current) void loadLabelOptions(current);
      else {
        labelOptionsRequest++;
        labelOptionsController?.abort();
        labelOptions = null;
      }
    }
  });

  onMount(() => () => {
    clearAiRequest();
    labelOptionsRequest++;
    labelOptionsController?.abort();
  });

  async function enhanceWithAi(): Promise<WholeDraftAppliedResult | undefined> {
    const conn = selectedCreateConn;
    if (!conn || aiBusy || composer.createBusy || composer.uploadsPending || !hasDraftInput || !validLabels) return undefined;
    const mode = aiMode;
    const ticket = ++aiRequest;
    activeConnection = conn.id;
    aiController = new AbortController();
    const signal = AbortSignal.any([lifetime, aiController.signal]);
    const isCurrentRequest = () => ticket === aiRequest && !signal.aborted && composer.creating && selectedCreateConn?.id === conn.id;
    aiBusy = true; aiStage = 0;
    aiTimers = AI_PROGRESS_DELAYS_MS.map((delay, index) => setTimeout(() => { if (aiRequest === ticket) aiStage = index + 1; }, delay));
    composer.createError = ''; aiNote = '';
    const before = { title: composer.title, body: composer.body, labels: [...composer.labels] };
    try {
      const drafted = await runTracedWholeDraft({
        connectionId: conn.id, mode, prompt: composer.prompt, title: composer.title, body: composer.body, labels: composer.labels, signal, isCurrentRequest,
      });
      if (!drafted || !isCurrentRequest()) return undefined;
      if (!isValidWholeDraftResponse(drafted, labelOptions, knownLabels)) {
        throw Object.assign(new Error('Invalid draft response'), { code: 'DRAFT_INVALID_RESPONSE' });
      }
      return { drafted: labelOptions === null ? { ...drafted, labels: before.labels } : drafted, before, mode, labelsUnavailable: labelOptions === null };
    } catch (error) {
      if (!isCurrentRequest()) return undefined;
      const code = problemCode(error);
      composer.createError = draftFailureMessage((code && DRAFT_PROBLEM_CATEGORIES[code]) || classifyDraftFailure(error), mode);
      return undefined;
    } finally {
      if (ticket === aiRequest) clearAiRequest();
    }
  }

  function applyWholeResult(result: WholeDraftAppliedResult): void {
    const { drafted, before, mode, labelsUnavailable } = result;
    previousDraft = before; previousFields = {};
    composer.title = drafted.title; composer.body = drafted.body;
    composer.labels = before.labels.length > COMPOSER_WHOLE_DRAFT_MAX_LABELS ? before.labels : drafted.labels;
    aiNote = mode === 'generate'
      ? 'Generated a structured title, description, and labels — review before creating.'
      : 'Enhanced your draft with clear structure and acceptance criteria — review before creating.';
    if (labelsUnavailable) aiNote += ' Label suggestions were not applied because label choices are unavailable.';
  }

  function undoAiEdit(draft: { title: string; body: string; labels: string[] }): void {
    composer.title = draft.title; composer.body = draft.body; composer.labels = draft.labels;
    previousDraft = null; previousFields = {}; aiNote = 'Restored your previous draft.';
  }

  async function generateField(
    field: ComposerDraftField,
    signal: AbortSignal,
    context: Omit<DraftIssueFieldDto, 'field' | 'prompt'>,
  ) {
    const conn = selectedCreateConn!;
    const combined = AbortSignal.any([lifetime, signal]);
    const result = await runTracedFieldDraft({ connectionId: conn.id, field, prompt: composer.prompt, context, labelPage, signal: combined });
    combined.throwIfAborted();
    if (!composer.creating || selectedCreateConn?.id !== conn.id) throw new Error('Invalid field response');
    return validateComposerFieldDraftResult(field, result);
  }

  function applyField(field: ComposerDraftField, value: string | string[]): void {
    const before = field === 'title' ? composer.title : field === 'description' ? composer.body : [...composer.labels];
    if (field === 'labels') composer.labels = value as string[];
    else if (field === 'title') composer.title = value as string;
    else composer.body = value as string;
    previousFields = { ...previousFields, [field]: before };
  }

  function undoField(field: ComposerDraftField): void {
    const value = previousFields[field];
    if (value === undefined) return;
    if (field === 'title') composer.title = value as string;
    else if (field === 'description') composer.body = value as string;
    else composer.labels = value as string[];
    const next = { ...previousFields };
    delete next[field];
    previousFields = next;
  }

  async function createWorkItem(launch: RunLaunchInput | undefined, shouldStart: boolean): Promise<void> {
    if (submitDisabled || hasScopedStarts || !selectedCreateConn) return;
    const conn = selectedCreateConn;
    if (referencedReceipts.length && composer.connectionId !== conn.id) {
      attachmentError = 'Return to the original repository or remove its screenshots before publishing.';
      return;
    }
    const title = composer.title.trim();
    composer.createBusy = true; composer.createError = '';
    const requestId = shouldStart ? crypto.randomUUID() : null;
    const local = conn.provider === 'local_git';
    if (local) {
      const key = JSON.stringify([conn.id, composer.batch, title, composer.body, composer.labels, referencedReceipts.map((r) => r.id)]);
      if (key !== pendingCreate?.key) pendingCreate = { key, id: crypto.randomUUID() };
    }
    try {
      await runTracedIssueCreate({
        connectionId: conn.id, title, body: composer.body, labels: composer.labels,
        ...(local && pendingCreate && { requestId: pendingCreate.id }),
        ...(referencedReceipts.length > 0 && {
          attachmentBatchId: composer.batch,
          attachmentReceiptIds: referencedReceipts.map((r) => r.id),
        }),
        launch, shouldStart, signal: lifetime,
        onCreateFailed: () => {
          composer.createError = local
            ? 'Could not confirm the local issue. Check the tracker branch, then retry this draft.'
            : 'Could not create the work item. Confirm the GitHub App has Issues: write permission on this repository.';
        },
        onCreated: async (created, ctx) => {
          if (signedOut || lifetime.aborted) return;
          pendingCreate = undefined;
          composer.prompt = ''; composer.title = ''; composer.body = ''; composer.receipts = [];
          composer.batch = crypto.randomUUID(); composer.connectionId = ''; composer.labels = [];
          previousDraft = null; previousFields = {}; aiNote = ''; bodyPreview = false; composer.creating = false;
          await onIssueCreated(
            { connection: conn, issue: created.issue, description: created.description, requestId, launch },
            ctx,
          );
        },
      });
    } catch { /* createError or pendingRun.error is already set by the failing phase. */ }
    finally { composer.createBusy = false; }
  }

  async function submitWorkItem(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (composer.uploadsPending) return;
    const action = (event.submitter as HTMLButtonElement | null)?.value;
    if (action === 'custom') customRunOpen = true;
    else await createWorkItem(undefined, action === 'start');
  }

  const showPendingRepoNotice = $derived(
    Boolean(queueReady && composer.creating && selectedCreateConn && editingKey !== composerKey && unsafeToLeave),
  );
  const showForm = $derived(Boolean(queueReady && composer.creating && selectedCreateConn && !showPendingRepoNotice));
</script>

{#if showPendingRepoNotice}
  <p role="status" class="notice">Return to the original repository to finish the pending action.</p>
{/if}

{#if showForm && selectedCreateConn}
  <form class="sheet composer roomy" onsubmit={(e) => void submitWorkItem(e)}>
    <div class="composer-head">
      <h2>Create work item</h2>
      <p class="muted">Write the issue yourself or send your draft and repository context to Copilot for suggestions.
        {selectedCreateConn?.provider === 'local_git' ? 'Creating the issue writes it to the local artifact branch.' : 'Review the result before publishing to GitHub.'}</p>
    </div>
    <div class="composer-fields">
      {#if createTargets.length > 1}
        <div class="field">
          <label for={`${uid}-repo`}>Repository</label>
          <select id={`${uid}-repo`} value={selectedCreateConn.id} disabled={aiBusy || unsafeToLeave || referencedReceipts.length > 0}
            onchange={(e) => { composer.targetConnectionId = e.currentTarget.value; }}>
            {#each createTargets as conn (conn.id)}<option value={conn.id}>{conn.name}</option>{/each}
          </select>
        </div>
      {/if}
      <AiAssistance mode="whole" bind:prompt={composer.prompt} context={fieldContext} field={aiMode} busy={aiBusy}
        disabled={composer.createBusy || anyFieldBusy || composer.uploadsPending > 0 || !validLabels}
        canGenerate={hasDraftInput} stage={aiStage} error={composer.createError} note={aiNote} canUndo={!!previousDraft}
        onGenerate={enhanceWithAi} onResult={(r) => applyWholeResult(r as WholeDraftAppliedResult)}
        onUndo={() => { if (previousDraft) undoAiEdit(previousDraft); }} />
      {#if composer.labels.length > COMPOSER_WHOLE_DRAFT_MAX_LABELS}
        <p class="muted">Whole-draft AI considers the first 10 labels. Your full selection will be preserved.</p>
      {/if}
      <div class="field">
        <label for={`${uid}-title`}>Title</label>
        <span class="draft-field">
          <input id={`${uid}-title`} type="text" bind:value={composer.title} required maxlength={COMPOSER_TITLE_MAX_LENGTH}
            placeholder="Short imperative summary of the change or bug…" disabled={aiBusy || composer.createBusy || fieldBusy.title} />
          {#if aiBusy}<span class="draft-shimmer" data-testid="draft-loading-title" aria-hidden="true"></span>{/if}
        </span>
        {#key selectedCreateConn.id}
          <AiAssistance mode="field" field="title" context={fieldContext} disabled={aiBusy || composer.createBusy}
            canUndo={previousFields.title !== undefined}
            onGenerate={(signal, context) => generateField('title', signal!, context!)}
            onResult={(value) => applyField('title', value as string)} onUndo={() => undoField('title')}
            onBusyChange={(busy) => { fieldBusy.title = busy; }} />
        {/key}
      </div>
      <div class="field">
        <div class="field-head">
          <label for={`${uid}-body`}>Description (Markdown)</label>
          <div class="seg-toggle mini-toggle" role="group" aria-label="Description view">
            <button type="button" aria-pressed={!bodyPreview} disabled={aiBusy || composer.createBusy || runStartBusy} onclick={() => { bodyPreview = false; }}>Write</button>
            <button type="button" aria-pressed={bodyPreview} disabled={aiBusy || composer.createBusy || runStartBusy} onclick={() => { bodyPreview = true; }}>Preview</button>
          </div>
        </div>
        <div class="draft-field">
          {#if bodyPreview}
            <div class="composer-preview" inert={aiBusy}>
              {#if composer.body.trim()}<MarkdownPreview markdown={composer.body} images={imagePreviews} />
              {:else}<p class="muted">Nothing to preview yet. Write Markdown or use Generate with AI.</p>{/if}
            </div>
          {:else}
            <textarea id={`${uid}-body`} rows="8" aria-describedby={`${uid}-upload-note`} bind:this={bodyInput} bind:value={composer.body}
              placeholder="Summary, context, requirements, and acceptance criteria…" disabled={aiBusy || composer.createBusy || fieldBusy.description}
              onpaste={(event) => { const files = event.clipboardData?.files; if (files?.length) { event.preventDefault(); attachmentStrip!.uploadFiles(files); } }}
              ondragover={(event) => { if (event.dataTransfer?.types.includes('Files')) event.preventDefault(); }}
              ondrop={(event) => { const files = event.dataTransfer?.files; if (files?.length) { event.preventDefault(); attachmentStrip!.uploadFiles(files); } }}></textarea>
          {/if}
          {#if aiBusy}<span class="draft-shimmer" data-testid="draft-loading-description" aria-hidden="true"></span>{/if}
        </div>
        <AttachmentStrip bind:this={attachmentStrip} {uid} {selectedCreateConn} {lifetime} {aiBusy} {bodyPreview}
          referencedReceiptsCount={referencedReceipts.length} getSelection={selection}
          bind:composer bind:attachmentError bind:attachmentStatus />
        {#key selectedCreateConn.id}
          <AiAssistance mode="field" field="description" context={fieldContext} disabled={aiBusy || composer.createBusy}
            canUndo={previousFields.description !== undefined}
            onGenerate={(signal, context) => generateField('description', signal!, context!)}
            onResult={(value) => applyField('description', value as string)} onUndo={() => undoField('description')}
            onBusyChange={(busy) => { fieldBusy.description = busy; }} />
        {/key}
      </div>
      <div class="field">
        <span class="draft-field">
          {#key selectedCreateConn.id}
            <ChoicePicker label="Labels (optional)" options={knownLabels} bind:value={composer.labels}
              allowNew={selectedCreateConn.provider === 'local_git'} disabled={aiBusy || composer.createBusy || fieldBusy.labels} />
          {/key}
          {#if aiBusy}<span class="draft-shimmer" data-testid="draft-loading-labels" aria-hidden="true"></span>{/if}
        </span>
        {#if labelOptionsLoading}<p role="status">Loading labels…</p>{/if}
        {#if labelOptionsError}<p role="alert">Labels could not be loaded. Your draft is preserved.</p>
          <button type="button" disabled={aiBusy || composer.createBusy || fieldBusy.labels} onclick={() => void loadLabelOptions(selectedCreateConn.id, labelRetryPage)}>Retry loading labels</button>
        {/if}
        {#if !validLabels}<p role="alert">Remove unavailable labels before continuing.</p>{/if}
        {#if labelOptions !== null}
          <div aria-label="Label pages">
            <button type="button" disabled={labelPage === 1 || labelOptionsLoading || aiBusy || composer.createBusy || fieldBusy.labels}
              onclick={() => void loadLabelOptions(selectedCreateConn.id, labelPage - 1)}>Previous labels</button>
            <span>{`Page ${labelPage}`}</span>
            <button type="button" disabled={!labelHasMore || labelOptionsLoading || aiBusy || composer.createBusy || fieldBusy.labels}
              onclick={() => void loadLabelOptions(selectedCreateConn.id, labelPage + 1)}>Next labels</button>
          </div>
        {/if}
        {#key selectedCreateConn.id}
          <AiAssistance mode="field" field="labels" context={fieldContext} options={labelOptions ?? []}
            disabled={aiBusy || composer.createBusy || !validLabels || labelOptions === null || labelOptionsLoading}
            canUndo={previousFields.labels !== undefined}
            onGenerate={(signal, context) => generateField('labels', signal!, context!)}
            onResult={(value) => applyField('labels', value as string[])} onUndo={() => undoField('labels')}
            onBusyChange={(busy) => { fieldBusy.labels = busy; }} />
        {/key}
      </div>
    </div>
    <div class="composer-actions">
      <button type="submit" class="primary" value="create" disabled={submitDisabled}>
        {composer.createBusy && !runStartBusy ? 'Creating…' : 'Create work item'}
      </button>
      <button type="submit" value="start" disabled={submitDisabled}>
        Create work item and start agentic run
      </button>
      <button type="submit" value="custom" disabled={submitDisabled}>
        Create work item and start custom agentic run
      </button>
      <button type="button" onclick={onDiscard} disabled={aiBusy || composer.createBusy || runStartBusy || composer.uploadsPending > 0}>Cancel</button>
    </div>
  </form>
{/if}

{#if selectedCreateConn}
  <CustomRunDialog bind:open={customRunOpen} connectionId={selectedCreateConn.id} {lifetime}
    onConfirm={(launch) => void createWorkItem(launch, true)} />
{/if}

<style>
  .composer { display: grid; gap: var(--space-4); padding: var(--space-5); border-color: var(--action); animation: sf-reveal 180ms ease-out both; }
  .composer-head { display: grid; gap: var(--space-1); }
  .composer-head h2 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  .composer-head p { margin: 0; font-size: var(--text-body); }
  .composer-fields { display: grid; gap: var(--space-3); }
  .composer-fields :where(label, .field) { display: grid; gap: var(--space-1); font-size: var(--text-label); font-weight: 600; color: var(--muted); }
  .composer-fields textarea { inline-size: 100%; padding: var(--space-2) var(--space-3); border: 1px solid var(--stroke); border-radius: var(--radius); font: inherit; color: var(--ink); font-weight: 400; }
  .draft-field { position: relative; display: block; min-inline-size: 0; }
  .draft-field input { inline-size: 100%; }
  .draft-shimmer {
    position: absolute;
    inset: 0;
    border-radius: var(--radius);
    background: linear-gradient(100deg, var(--quiet) 25%, var(--selection) 50%, var(--quiet) 75%);
    background-size: 200% 100%;
    animation: draft-shimmer 1.5s ease-in-out infinite;
    pointer-events: none;
  }
  @keyframes draft-shimmer { from { background-position: 100% 0; } to { background-position: -100% 0; } }
  @media (prefers-reduced-motion: reduce) { .draft-shimmer { animation: none; } }
  .field-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .seg-toggle { display: inline-flex; }
  .seg-toggle button { border-radius: 0; border-color: var(--line); }
  .seg-toggle button:first-child { border-radius: var(--radius) 0 0 var(--radius); }
  .seg-toggle button:last-child { border-radius: 0 var(--radius) var(--radius) 0; margin-inline-start: -1px; }
  .seg-toggle button[aria-pressed='true'] { position: relative; z-index: 1; border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .mini-toggle button { min-height: var(--target); padding: 2px 10px; font-size: var(--text-label); }
  .composer-preview {
    min-block-size: 140px;
    padding: var(--space-3);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--canvas);
    color: var(--ink);
    font-weight: 400;
  }
  .composer-preview p { margin: 0; font-size: var(--text-body); }
  .composer-actions { display: flex; flex-wrap: wrap; gap: var(--space-2); }
</style>
