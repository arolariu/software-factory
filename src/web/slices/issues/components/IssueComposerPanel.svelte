<script lang="ts">
  import type { Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import type { DraftIssueFieldDto, IssueCreatedDto } from '../../../../shared/slices/issues/schemas.js';
  import { classifyDraftFailure, draftFailureMessage } from '../../../../shared/slices/issues/draft.js';
  import type { ConnectionItemDto } from '../../../../shared/slices/repositories/schemas.js';
  import type { RunLaunch as RunLaunchInput } from '../../runs/api.js';
  import { accessProblem, problemCode, problemFields } from '../../../shell/http/client.js';
  import { useShell } from '../../../shell/context.js';
  import { submitKeyLabel } from '../../../shell/ui/keys.js';
  import { disabledReason } from '../../../shell/ui/tooltip.svelte.js';
  import MarkdownField from './MarkdownField.svelte';
  import DraftReview from './DraftReview.svelte';
  import { draftParts, type Field } from '../edit-values.js';
  import CharacterCount from './CharacterCount.svelte';
  import AiDraftDiffPanel from './AiDraftDiffPanel.svelte';
  import CustomRunDialog from '../../runs/components/CustomRunDialog.svelte';
  import AiAssistance from '../AiAssistance.svelte';
  import {
    fetchIssueCreateOptions, runTracedFieldDraft, runTracedIssueCreate, runTracedWholeDraft,
  } from '../api.js';
  import { brainstormRepositoryHint, supportsBrainstorm } from '../brainstorm-api.js';
  import ChoicePicker from '../ChoicePicker.svelte';
  import {
    COMPOSER_DRAFT_BODY_MAX_LENGTH, COMPOSER_TITLE_MAX_LENGTH,
    COMPOSER_WHOLE_DRAFT_MAX_LABELS, DRAFT_PROBLEM_CATEGORIES,
  } from '../constants.js';
  import {
    extractReferencedReceipts, isValidWholeDraftResponse, similarOpenIssues, validateComposerFieldDraftResult,
  } from '../model.js';
  import type { ComposerDraftField, ComposerDraftState, LocalCreateRequestId, ScopedIssue, WholeDraftAppliedResult } from '../types.js';
  import AttachmentStrip from './AttachmentStrip.svelte';

  let {
    uid, composer = $bindable(), createTargets, selectedCreateConn, editingKey, composerKey, candidates = [],
    unsafeToLeave, runStartBusy, hasScopedStarts, signedOut, lifetime, queueReady = true,
    discarding = false, onDiscard, localCreateRequestId, onIssueCreated, onBrainstorm,
  }: {
    uid: string; composer: ComposerDraftState; createTargets: readonly ConnectionItemDto[];
    candidates?: readonly ScopedIssue[];
    selectedCreateConn: ConnectionItemDto | null; editingKey: string | null; composerKey: string | null;
    unsafeToLeave: boolean; runStartBusy: boolean; hasScopedStarts: boolean;
    signedOut: boolean; lifetime: AbortSignal; queueReady?: boolean;
    discarding?: boolean; onDiscard: (trigger: HTMLButtonElement) => void;
    localCreateRequestId: LocalCreateRequestId;
    onBrainstorm?: () => void;
    onIssueCreated: (
      payload: {
        connection: ConnectionItemDto; issue: IssueCreatedDto['issue'];
        description: IssueCreatedDto['description'];
        requestId: string | null; launch: RunLaunchInput | undefined;
      },
      traceContext: Context,
    ) => Promise<void>;
  } = $props();

  const shell = useShell();
  let labelOptions = $state<string[] | null>(null);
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
  let aiRequest = 0;
  let aiController: AbortController | undefined;
  let aiNote = $state('');
  type DraftSnapshot = WholeDraftAppliedResult['before'];
  type DraftValue = DraftSnapshot[keyof DraftSnapshot];
  type FieldEdit = { before: DraftValue; applied: DraftValue };
  let wholeEdit = $state.raw<{ before: DraftSnapshot; applied: DraftSnapshot } | null>(null);
  let review = $state.raw<{ body: string; sourceBody: string; whole?: WholeDraftAppliedResult }>();
  let fieldBusy = $state<Record<ComposerDraftField, boolean>>({
    title: false,
    description: false,
    labels: false,
  });
  let previousFields = $state<Partial<Record<ComposerDraftField, FieldEdit>>>({});
  const anyFieldBusy = $derived(Object.values(fieldBusy).some(Boolean));
  let customRun = $state({ open: false });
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
    body: draftParts(composer.body).included,
    labels: [...composer.labels],
  });
  const pending = $derived(aiBusy || anyFieldBusy || composer.createBusy || runStartBusy || composer.uploadsPending > 0);
  const waiting = $derived(pending || composer.recoveries.length > 0);
  const blocked = $derived(!composer.title.trim() ? 'Enter a title first.' : !validLabels ? 'Remove unavailable labels.' : null);
  const submitDisabled = $derived(waiting || !!blocked);
  const brainstormBlocked = $derived.by(() => {
    if (selectedCreateConn && !supportsBrainstorm(selectedCreateConn)) return brainstormRepositoryHint;
    if (composer.receipts.length) return 'Brainstorming needs a text-only draft. Your uploaded screenshots stay here.';
    if (composer.body.length > COMPOSER_DRAFT_BODY_MAX_LENGTH || composer.labels.length > COMPOSER_WHOLE_DRAFT_MAX_LABELS) {
      return 'Brainstorming accepts up to 20,000 description characters and 10 labels.';
    }
    return !validLabels ? 'Remove unavailable labels.' : null;
  });

  function selection() {
    return bodyInput
      ? { start: bodyInput.selectionStart, end: bodyInput.selectionEnd }
      : { start: composer.body.length, end: composer.body.length };
  }

  export function clearAiRequest(): void {
    review = undefined;
    aiRequest++;
    aiController?.abort();
    aiController = undefined;
    aiBusy = false;
  }

  /** Resets transient composer UI banners, undo buffers, and preview toggles when restoring or discarding a draft. */
  export function resetTransientState(): void {
    shell.pulse?.dismissAuthRescue();
    clearAiRequest();
    wholeEdit = null; previousFields = {}; aiNote = ''; composer.createError = '';
    attachmentError = ''; attachmentStatus = ''; customRun = { open: false }; bodyPreview = false;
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
            [...composer.labels, ...(previousFields.labels?.before ?? []), ...(wholeEdit?.before.labels ?? [])].filter(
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
      review = undefined;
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

  function draftSnapshot(): DraftSnapshot {
    return { title: composer.title, body: composer.body, labels: [...composer.labels] };
  }

  async function enhanceWithAi(requestSignal?: AbortSignal): Promise<WholeDraftAppliedResult | undefined> {
    const conn = selectedCreateConn;
    if (!conn || aiBusy || composer.createBusy || composer.uploadsPending || !hasDraftInput || !validLabels) return undefined;
    const mode = aiMode;
    const ticket = ++aiRequest;
    activeConnection = conn.id;
    aiController = new AbortController();
    const signal = AbortSignal.any([lifetime, aiController.signal, ...(requestSignal ? [requestSignal] : [])]);
    const isCurrentRequest = () => ticket === aiRequest && !signal.aborted && composer.creating && selectedCreateConn?.id === conn.id;
    const cancel = () => { if (ticket === aiRequest) clearAiRequest(); };
    requestSignal?.addEventListener('abort', cancel, { once: true });
    aiBusy = true;
    composer.createError = ''; aiNote = '';
    const before = draftSnapshot();
    try {
      const drafted = await runTracedWholeDraft({
        connectionId: conn.id, mode, prompt: composer.prompt, title: composer.title, body: composer.body, labels: composer.labels, signal, isCurrentRequest,
      });
      if (!drafted || !isCurrentRequest()) return undefined;
      if (!isValidWholeDraftResponse(drafted, labelOptions, knownLabels)) {
        throw Object.assign(new Error('Invalid draft response'), { code: 'DRAFT_INVALID_RESPONSE' });
      }
      return { drafted, before, mode, labelsUnavailable: labelOptions === null };
    } catch (error) {
      if (!isCurrentRequest()) return undefined;
      const code = problemCode(error);
      composer.createError = draftFailureMessage((code && DRAFT_PROBLEM_CATEGORIES[code]) || classifyDraftFailure(error), mode);
      return undefined;
    } finally {
      requestSignal?.removeEventListener('abort', cancel);
      cancel();
    }
  }

  function applyWholeResult(result: WholeDraftAppliedResult, selected?: ReadonlySet<Field>, body?: string): void {
    const { drafted, before, mode, labelsUnavailable } = result;
    if (!selected && draftParts(before.body).omitted) {
      review = { body: drafted.body, sourceBody: before.body, whole: result };
      return;
    }
    const applied = {
      title: selected && !selected.has('title') ? before.title : drafted.title,
      body: selected && !selected.has('description') ? before.body : body ?? drafted.body,
      labels: (selected && !selected.has('labels')) || labelsUnavailable || before.labels.length > COMPOSER_WHOLE_DRAFT_MAX_LABELS ? before.labels : drafted.labels,
    };
    wholeEdit = { before, applied }; previousFields = {};
    composer.title = applied.title; composer.body = applied.body; composer.labels = [...applied.labels];
    aiNote = mode === 'generate'
      ? 'Generated a structured title, description, and labels — review before creating.'
      : 'Enhanced your draft with clear structure and acceptance criteria — review before creating.';
    if (labelsUnavailable) aiNote += ' Label suggestions were not applied because label choices are unavailable.';
  }

  function sameValue(a: DraftValue, b: DraftValue): boolean {
    return typeof a === 'string' ? a === b :
      Array.isArray(b) && a.length === b.length && a.every((label, i) => label === b[i]);
  }

  const fieldName = (key: keyof DraftSnapshot): ComposerDraftField => key === 'body' ? 'description' : key;
  const restored = (key: keyof DraftSnapshot) => !wholeEdit || sameValue(composer[key], wholeEdit.before[key]);

  async function confirmRevert(conflicts: (keyof DraftSnapshot)[], only?: keyof DraftSnapshot) {
    const confirmed = await shell.confirm?.({
      title: only ? `Revert ${fieldName(only)}?` : 'Undo AI changes?',
      message: `Restoring the previous values will discard your later edits to ${conflicts.map(fieldName).join(', ')}.`,
      tone: 'danger', cancelLabel: 'Keep editing', confirmLabel: 'Discard changes',
    });
    return confirmed && !lifetime.aborted && showForm;
  }

  async function undoAiEdit(only?: keyof DraftSnapshot): Promise<void> {
    const edit = wholeEdit;
    if (!edit) return;
    const fields = (['title', 'body', 'labels'] as const).filter((key) =>
      (!only || only === key) && !restored(key) && !sameValue(edit.before[key], edit.applied[key]));
    const current = draftSnapshot();
    const conflicts = fields.filter((key) => {
      if (sameValue(current[key], edit.applied[key])) return false;
      // An untouched follow-up field suggestion can still be undone with the whole draft.
      const next = previousFields[fieldName(key)];
      return !next || !sameValue(next.before, edit.applied[key]) || !sameValue(next.applied, current[key]);
    });
    if (conflicts.length) {
      if (!await confirmRevert(conflicts, only) || wholeEdit !== edit ||
          fields.some((key) => !sameValue(current[key], composer[key]))) return;
    }
    for (const key of fields) {
      if (key === 'labels') composer.labels = [...edit.before.labels];
      else composer[key] = edit.before[key];
      delete previousFields[fieldName(key)];
    }
    if (!only) {
      wholeEdit = null; aiNote = 'Undid AI changes.';
    }
  }

  async function generateField(
    field: ComposerDraftField,
    signal: AbortSignal,
    context: Omit<DraftIssueFieldDto, 'field' | 'prompt'>,
  ) {
    const conn = selectedCreateConn!;
    const sourceBody = composer.body;
    const combined = AbortSignal.any([lifetime, signal]);
    const result = await runTracedFieldDraft({ connectionId: conn.id, field, prompt: composer.prompt, context, labelPage, signal: combined });
    combined.throwIfAborted();
    if (!composer.creating || selectedCreateConn?.id !== conn.id ||
      (field === 'description' && composer.body !== sourceBody)) throw new Error('Invalid field response');
    return validateComposerFieldDraftResult(field, result);
  }

  function applyField(field: ComposerDraftField, value: string | string[]): void {
    review = undefined;
    if (field === 'description' && typeof value === 'string' && draftParts(composer.body).omitted) {
      review = { body: value, sourceBody: composer.body };
      return;
    }
    const before = field === 'title' ? composer.title : field === 'description' ? composer.body : [...composer.labels];
    if (field === 'labels') composer.labels = value as string[];
    else if (field === 'title') composer.title = value as string;
    else composer.body = value as string;
    previousFields = { ...previousFields, [field]: { before, applied: value } };
  }

  function applyReviewed(selected: ReadonlySet<Field>, body: string) {
    if (!review || pending || !showForm || lifetime.aborted) return;
    if (review.whole) applyWholeResult({ ...review.whole, before: draftSnapshot() }, selected, body);
    else {
      previousFields.description = { before: composer.body, applied: body };
      composer.body = body;
    }
    review = undefined;
  }

  async function undoField(field: ComposerDraftField): Promise<void> {
    const edit = previousFields[field];
    if (!edit) return;
    const key = field === 'description' ? 'body' : field;
    const current = draftSnapshot()[key];
    if (!sameValue(current, edit.applied) && !sameValue(current, edit.before)) {
      if (!await confirmRevert([key], key) || previousFields[field] !== edit ||
          !sameValue(current, composer[key])) return;
    }
    if (Array.isArray(edit.before)) composer.labels = [...edit.before];
    else if (field === 'title') composer.title = edit.before;
    else composer.body = edit.before;
    delete previousFields[field];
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
    try {
      await runTracedIssueCreate({
        connectionId: conn.id, title, body: composer.body, labels: composer.labels,
        localCreateRequestId,
        ...(referencedReceipts.length > 0 && {
          attachmentBatchId: composer.batch,
          attachmentReceiptIds: referencedReceipts.map((r) => r.id),
        }),
        launch, shouldStart, signal: lifetime,
        onCreateFailed: (error) => {
          if (signedOut || lifetime.aborted) return;
          if (problemCode(error) === 'REQUEST_ID_REUSED') {
            composer.createError = 'A previous submission has different fields. Check the repository, then discard this draft to start a new submission.';
            return;
          }
          if (problemFields(error).some(field => field.field === 'body' && field.code === 'TOO_LONG')) {
            composer.createError = 'Shorten the description to leave room for the GitHub publication marker and any evidence instructions.';
            return;
          }
          const rescue = accessProblem(error) === 'AUTH_REQUIRED' || error instanceof TypeError;
          if (rescue) shell.pulse?.reportAuthWriteBlocked(`${title}\n\n${composer.body}`);
          composer.createError = local
            ? 'Could not confirm the local issue. Check the tracker branch, then retry this draft.'
            : ['ISSUE_UPDATE_UNCERTAIN', 'ISSUE_UPDATE_PENDING'].includes(problemCode(error) ?? '')
              ? 'Creation is unconfirmed. Submit the unchanged draft to recheck GitHub without publishing again. Editing it starts a new request.'
            : rescue ? 'Creation was not confirmed. Check the repository before publishing again.'
              : 'Could not create the work item. Confirm the GitHub App has Issues: write permission on this repository.';
        },
        onCreated: async (created, ctx) => {
          if (signedOut || lifetime.aborted) return;
          await onIssueCreated(
            { connection: conn, ...created, requestId: created.recovered ? null : requestId, launch },
            ctx,
          );
        },
      });
    } catch { /* createError or pendingRun.error is already set by the failing phase. */ }
    finally { composer.createBusy = false; }
  }

  async function submitWorkItem(event: SubmitEvent): Promise<void> {
    event.preventDefault();
    if (submitDisabled || hasScopedStarts) return;
    const action = (event.submitter as HTMLButtonElement | null)?.value;
    if (action === 'custom') customRun.open = true;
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
        canGenerate={hasDraftInput} error={composer.createError} note={aiNote} canUndo={!!wholeEdit}
        onGenerate={enhanceWithAi} onResult={(r) => applyWholeResult(r as WholeDraftAppliedResult)}
        onUndo={() => void undoAiEdit()} />
      {#if review}
        {@const whole = review.whole}
        {#key review}
          <DraftReview current={draftSnapshot()} sourceBody={review.sourceBody} suggestion={{ body: review.body, ...(whole && { title: whole.drafted.title }),
            ...(whole && !whole.labelsUnavailable && composer.labels.length <= COMPOSER_WHOLE_DRAFT_MAX_LABELS && { labels: whole.drafted.labels }) }}
            disabled={pending} onApply={applyReviewed} onCancel={() => { review = undefined; }} />
        {/key}
      {/if}
      {#if wholeEdit}
        <AiDraftDiffPanel before={wholeEdit.before} applied={wholeEdit.applied} {restored}
          disabled={aiBusy || anyFieldBusy || composer.createBusy || composer.uploadsPending > 0}
          onRevertField={undoAiEdit} onRevertAll={() => void undoAiEdit()} />
      {/if}
      {#if composer.labels.length > COMPOSER_WHOLE_DRAFT_MAX_LABELS}
        <p class="muted">Whole-draft AI considers the first 10 labels. Your full selection will be preserved.</p>
      {/if}
      <div class="field">
        <label for={`${uid}-title`}>Title</label>
        <CharacterCount value={composer.title} limit={COMPOSER_TITLE_MAX_LENGTH} />
        <span class="draft-field">
          <input id={`${uid}-title`} type="text" bind:value={composer.title} required maxlength={COMPOSER_TITLE_MAX_LENGTH}
            placeholder="Short imperative summary of the change or bug…" disabled={aiBusy || composer.createBusy || fieldBusy.title} />
          {#if aiBusy}<span class="draft-shimmer" data-testid="draft-loading-title" aria-hidden="true"></span>{/if}
        </span>
        {#key selectedCreateConn.id}
          {@const similar = similarOpenIssues(composer.title, selectedCreateConn.id, candidates)}
          {#if similar.length}
            <details>
              <summary>Similar open issues in loaded items</summary>
              <ul>
                {#each similar as { item } (item.key)}
                  <li><a href={item.url} target="_blank" rel="noreferrer">#{item.key} {item.title}</a></li>
                {/each}
              </ul>
            </details>
          {/if}
          <AiAssistance mode="field" field="title" context={fieldContext} disabled={aiBusy || composer.createBusy}
            canUndo={previousFields.title !== undefined}
            onGenerate={(signal, context) => generateField('title', signal!, context!)}
            onResult={(value) => applyField('title', value as string)} onUndo={() => undoField('title')}
            onBusyChange={(busy) => { fieldBusy.title = busy; }} />
        {/key}
      </div>
      <div class="field">
        <div class="draft-field">
          <MarkdownField id={`${uid}-body`} label="Description (Markdown)" describedBy={`${uid}-upload-note`}
            bind:input={bodyInput} bind:value={composer.body} bind:preview={bodyPreview} images={imagePreviews}
            disabled={aiBusy || composer.createBusy || fieldBusy.description || runStartBusy}
            onFiles={(files) => attachmentStrip?.reviewFiles(files)} onSubmit={() => void createWorkItem(undefined, false)} />
          {#if aiBusy}<span class="draft-shimmer" data-testid="draft-loading-description" aria-hidden="true"></span>{/if}
        </div>
        <AttachmentStrip bind:this={attachmentStrip} {uid} {selectedCreateConn} {lifetime} {aiBusy} {bodyPreview}
          {referencedReceipts} getSelection={selection}
          restoreSelection={({ start, end }) => { bodyInput?.focus(); bodyInput?.setSelectionRange(start, end); }}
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
    <p class="muted">Create and start publishes the issue first. If the run cannot start, the issue stays published.</p>
    <div class="composer-actions">
      <button type="submit" class="primary" value="create" disabled={waiting} {@attach disabledReason(() => blocked)}>
        {composer.createBusy && !runStartBusy ? 'Creating…' : 'Create work item'}
      </button>
      <kbd>{submitKeyLabel}</kbd>
      {#if onBrainstorm}
        <button type="button" disabled={waiting || !!brainstormBlocked} onclick={onBrainstorm}
          aria-describedby={brainstormBlocked ? `${uid}-brainstorm-blocked` : undefined}>
          Brainstorm with AI
        </button>
      {/if}
      <button type="submit" value="start" disabled={submitDisabled}>
        Create work item and start agentic run
      </button>
      <button type="submit" value="custom" disabled={submitDisabled}>
        Create work item and start custom agentic run
      </button>
      <button type="button" class="danger-action" disabled={pending || discarding}
        onclick={(event) => onDiscard(event.currentTarget)}>Discard draft</button>
    </div>
    {#if onBrainstorm && brainstormBlocked}
      <p id={`${uid}-brainstorm-blocked`} class="muted">{brainstormBlocked}</p>
    {/if}
  </form>
{/if}

{#if selectedCreateConn}
  {#key customRun}
    <CustomRunDialog bind:open={customRun.open} connectionId={selectedCreateConn.id} {lifetime}
      onConfirm={(launch) => void createWorkItem(launch, true)} />
  {/key}
{/if}

<style>
  .composer { display: grid; gap: var(--space-4); padding: var(--space-5); border-color: var(--action); animation: sf-reveal 180ms ease-out both; }
  .composer-head { display: grid; gap: var(--space-1); }
  .composer-head h2 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  .composer-head p { margin: 0; font-size: var(--text-body); }
  .composer-fields { display: grid; gap: var(--space-3); }
  .composer-fields :where(label, .field) { display: grid; gap: var(--space-1); font-size: var(--text-label); font-weight: 600; color: var(--muted); }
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
  .composer-actions { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
</style>
