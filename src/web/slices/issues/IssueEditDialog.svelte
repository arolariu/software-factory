<script lang="ts">
  import { context, type Context } from '@opentelemetry/api';
  import { onMount } from 'svelte';
  import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
  import type { DraftedIssueDto, DraftedIssueFieldDto, IssueDetailDto, IssueUpdatedDto, UpdateIssueDto } from '../../../shared/slices/issues/schemas.js';
  import { useShell } from '../../shell/context.js';
  import { PortalReadError, problemCode, readPortal } from '../../shell/http/client.js';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import { safeMarkdown } from '../../shell/ui/markdown.js';
  import AiAssistance from './AiAssistance.svelte';
  import ChoicePicker from './ChoicePicker.svelte';
  import {
    AI_PROGRESS_DELAYS_MS,
    COMPOSER_BODY_MAX_LENGTH,
    COMPOSER_DRAFT_BODY_MAX_LENGTH,
    COMPOSER_PROMPT_MAX_LENGTH,
    COMPOSER_TITLE_MAX_LENGTH,
    COMPOSER_WHOLE_DRAFT_MAX_LABELS,
    EDIT_DIALOG_LABELS_MAX,
  } from './constants.js';

  let { connectionId, issueKey, lifetime, onClose, onSaved, allowNewLabels = false }: {
    connectionId: string; issueKey: string; lifetime: AbortSignal;
    allowNewLabels?: boolean;
    onClose: () => void; onSaved: (issue: IssueUpdatedDto['issue'], baselineRevision: string) => void;
  } = $props();
  type Field = 'title' | 'description' | 'labels' | 'assignees';
  type Values = { title: string; description: string; labels: string[]; assignees: string[] };
  const uid = $props.id();
  const shell = useShell();
  const path = $derived(`/api/connections/${encodeURIComponent(connectionId)}/issues/${encodeURIComponent(issueKey)}`);
  let dialog: HTMLDialogElement;
  let detail = $state<IssueDetailDto | null>(null);
  let values = $state<Values>({ title: '', description: '', labels: [], assignees: [] });
  let baseline = $state<Values>({ title: '', description: '', labels: [], assignees: [] });
  let loading = $state(true);
  let saving = $state(false);
  let error = $state('');
  let conflict = $state(false);
  let uncertain = $state(false);
  let confirmation = $state<'close' | 'reload' | null>(null);
  let prompt = $state('');
  let aiBusy = $state(false);
  let aiStage = $state(0);
  let aiError = $state('');
  let candidate = $state<DraftedIssueDto | null>(null);
  let wholeUndo = $state<Values | null>(null);
  let fieldUndo = $state<Partial<Record<Field, string | string[]>>>({});
  let busy = $state<Record<Field, boolean>>({ title: false, description: false, labels: false, assignees: false });
  let pending: { key: string; id: string } | undefined;
  let controller = new AbortController();
  const signal = $derived(AbortSignal.any([lifetime, controller.signal]));
  const fields = $derived(detail?.edit.available ? detail.edit.fields : []);
  const labelField = $derived(fields.find((f) => f.name === 'labels'));
  const descriptionField = $derived(fields.find((f) => f.name === 'description'));
  const fieldContext = $derived({
    issueKey, title: values.title.slice(0, COMPOSER_TITLE_MAX_LENGTH), body: values.description.slice(0, COMPOSER_DRAFT_BODY_MAX_LENGTH),
    labels: [...values.labels], assignees: [...values.assignees],
  });
  function fieldChanged(field: Field) {
    if (field === 'labels' || field === 'assignees') {
      return values[field].length !== baseline[field].length || values[field].some((value) => !baseline[field].includes(value));
    }
    return field === 'title' ? values.title.trim() !== baseline.title : values.description !== baseline.description;
  }
  const changed = $derived(fields.some((f) => fieldChanged(f.name)));
  const anyBusy = $derived(Object.values(busy).some(Boolean));
  const invalid = $derived(fields.some((f) => {
    if (f.name === 'title') return (f.required && !values.title.trim()) || values.title.length > COMPOSER_TITLE_MAX_LENGTH;
    if (f.name === 'description') return (f.required && !values.description.trim()) || values.description.length > COMPOSER_BODY_MAX_LENGTH;
    if (f.name === 'labels') return fieldChanged('labels') && ((f.required && !values.labels.length) ||
      values.labels.length > EDIT_DIALOG_LABELS_MAX || (!allowNewLabels && values.labels.some((v) => !f.options.includes(v))));
    return fieldChanged('assignees') && ((f.required && !values.assignees.length) || values.assignees.length > EDIT_DIALOG_LABELS_MAX || values.assignees.some((v) => !f.options.some((p) => p.id === v)));
  }));
  const copy = (v: Values): Values => ({ ...v, labels: [...v.labels], assignees: [...v.assignees] });
  const generatedDescription = (text: string) => descriptionField?.name === 'description' && descriptionField.value.format === 'html' ? safeMarkdown(text) : text;

  onMount(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const release = shell.guardLeave?.(() => changed || !!candidate || saving || aiBusy || anyBusy);
    dialog.showModal();
    void load();
    return () => { release?.(); controller.abort(); if (dialog.open) dialog.close(); if (previous?.isConnected) previous.focus(); };
  });

  async function load() {
    loading = true;
    error = '';
    try {
      const result = await readPortal<IssueDetailDto>(`${path}?limit=1`, signal);
      signal.throwIfAborted();
      detail = result;
      const next: Values = { title: result.issue.title, description: result.description.content, labels: [], assignees: [] };
      if (result.edit.available) for (const field of result.edit.fields) {
        if (field.name === 'title') next.title = field.value;
        if (field.name === 'description') next.description = field.value.content;
        if (field.name === 'labels') next.labels = [...field.value];
        if (field.name === 'assignees') next.assignees = field.value.map((p) => p.id);
      }
      values = copy(next); baseline = copy(next);
      conflict = false; uncertain = false; candidate = null; wholeUndo = null; fieldUndo = {}; pending = undefined;
    } catch {
      if (!signal.aborted) error = 'Could not load the work item. Try again.';
    } finally { loading = false; }
  }

  function close() {
    if (saving || aiBusy || anyBusy) return;
    if (changed || candidate) confirmation = 'close';
    else onClose();
  }
  function reload() {
    if (changed || candidate) confirmation = 'reload';
    else void load();
  }
  async function post<T>(url: string, payload: unknown, requestSignal: AbortSignal, traceContext?: Context): Promise<T> {
    const parentCtx = traceContext ?? context.active();
    const { csrfToken } = await readPortal<CsrfDto>('/api/auth/csrf', requestSignal, undefined, parentCtx);
    return readPortal<T>(url, requestSignal, {
      method: 'POST', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, parentCtx);
  }
  async function save() {
    if (!detail?.edit.available || !changed || invalid || saving || conflict || aiBusy || anyBusy) return;
    const changes: UpdateIssueDto['changes'] = {};
    for (const field of fields) {
      if (!fieldChanged(field.name)) continue;
      if (field.name === 'title') changes.title = values.title;
      if (field.name === 'description') changes.body = values.description;
      if (field.name === 'labels') changes.labels = [...values.labels];
      if (field.name === 'assignees') changes.assignees = [...values.assignees];
    }
    const key = JSON.stringify({ revision: detail.edit.revision, changes });
    if (!pending || pending.key !== key) pending = { key, id: crypto.randomUUID() };
    saving = true; error = '';
    let writeStarted = false;
    try {
      const result = await trackAction('ui.action.work.issue_edit', {
        'ui.component': 'IssueEditDialog',
        'connection.id': connectionId,
      }, async (ctx) => {
        const { csrfToken } = await readPortal<CsrfDto>('/api/auth/csrf', signal, undefined, ctx);
        writeStarted = true;
        return readPortal<IssueUpdatedDto>(path, signal, {
          method: 'PATCH', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
          body: JSON.stringify({ requestId: pending!.id, expectedRevision: detail!.edit.available ? detail!.edit.revision : '', changes }),
        }, ctx);
      });
      if (!signal.aborted) onSaved(result.issue, detail.edit.revision);
    } catch (e) {
      const code = problemCode(e);
      const terminal = writeStarted && e instanceof PortalReadError && e.effectFailed;
      conflict = (!uncertain || terminal) && (code === 'ISSUE_CHANGED' || code === 'ISSUE_CLOSED' || code === 'CAPABILITY_UNAVAILABLE');
      uncertain = !conflict && (uncertain
        ? !terminal
        : writeStarted && (!(e instanceof PortalReadError) || e.status >= 500 || code === 'ISSUE_UPDATE_PENDING' || code === 'ISSUE_UPDATE_UNCERTAIN'));
      if (!uncertain) pending = undefined;
      error = conflict ? 'This work item changed or closed remotely. Reload from the host to continue.' :
        uncertain ? 'The save outcome is not yet known. Retry the same save or reload from the host before making further changes.' :
          'Could not save the work item. Your edits are preserved; retry or reload.';
    } finally { saving = false; }
  }
  async function generateWhole(requestSignal?: AbortSignal): Promise<DraftedIssueDto | undefined> {
    const combined = AbortSignal.any([signal, requestSignal!]);
    aiBusy = true; aiError = ''; aiStage = 0;
    const timers = AI_PROGRESS_DELAYS_MS.map((delay, i) => setTimeout(() => { aiStage = i + 1; }, delay));
    try {
      const result = await trackAction('ui.action.draft.generate', {
        'ui.component': 'IssueEditDialog',
        'connection.id': connectionId,
        'operation.name': 'enhance',
      }, () => post<DraftedIssueDto>(`/api/connections/${encodeURIComponent(connectionId)}/issues/draft`, {
        mode: 'enhance', ...(prompt.trim() && { prompt: prompt.trim() }), title: values.title.slice(0, COMPOSER_TITLE_MAX_LENGTH),
        body: values.description.slice(0, COMPOSER_DRAFT_BODY_MAX_LENGTH), labels: values.labels.slice(0, COMPOSER_WHOLE_DRAFT_MAX_LABELS),
      }, combined));
      if (!result.title?.trim() || result.title.length > COMPOSER_TITLE_MAX_LENGTH || !result.body?.trim() || result.body.length > COMPOSER_DRAFT_BODY_MAX_LENGTH ||
          !Array.isArray(result.labels) || (labelField?.name === 'labels' && result.labels.some((label) => !labelField.options.includes(label)))) {
        throw new Error('Invalid draft');
      }
      return result;
    } catch {
      if (!combined.aborted) aiError = 'Could not generate a draft. Your edits are preserved; try again.';
      return undefined;
    } finally { timers.forEach(clearTimeout); aiBusy = false; }
  }
  function applyCandidate() {
    const next = candidate!;
    wholeUndo = copy(values);
    if (fields.some((f) => f.name === 'title')) values.title = next.title;
    if (fields.some((f) => f.name === 'description')) values.description = generatedDescription(next.body);
    if (labelField?.name === 'labels') values.labels = [...new Set([...next.labels, ...values.labels.slice(COMPOSER_WHOLE_DRAFT_MAX_LABELS)])];
    candidate = null; fieldUndo = {};
  }
  async function generateField(field: Field, requestSignal?: AbortSignal) {
    const result = await trackAction('ui.action.draft.enhance_field', {
      'ui.component': 'IssueEditDialog',
      'connection.id': connectionId,
      'operation.name': field,
    }, () => post<DraftedIssueFieldDto>(`/api/connections/${encodeURIComponent(connectionId)}/issues/draft-field`,
      { field, prompt: prompt.slice(0, COMPOSER_PROMPT_MAX_LENGTH), ...fieldContext }, AbortSignal.any([signal, requestSignal!])));
    if (result.field !== field) throw new Error('Invalid field');
    if (field === 'title' || field === 'description') {
      if (typeof result.value !== 'string' || !result.value.trim() || result.value.length > (field === 'title' ? COMPOSER_TITLE_MAX_LENGTH : COMPOSER_DRAFT_BODY_MAX_LENGTH)) throw new Error('Invalid value');
    } else if (!Array.isArray(result.value) || result.value.length > EDIT_DIALOG_LABELS_MAX) throw new Error('Invalid choices');
    return result.value;
  }
  function applyField(field: Field, result: unknown) {
    if ((field === 'title' || field === 'description') && typeof result === 'string') {
      fieldUndo = { ...fieldUndo, [field]: values[field] }; values[field] = field === 'description' ? generatedDescription(result) : result;
    } else if ((field === 'labels' || field === 'assignees') && Array.isArray(result) && result.every((v) => typeof v === 'string')) {
      fieldUndo = { ...fieldUndo, [field]: [...values[field]] }; values[field] = result;
    }
  }
  function undoField(field: Field) {
    const old = fieldUndo[field];
    if ((field === 'title' || field === 'description') && typeof old === 'string') values[field] = old;
    if ((field === 'labels' || field === 'assignees') && Array.isArray(old)) values[field] = old;
    delete fieldUndo[field];
  }
</script>

<dialog bind:this={dialog} aria-labelledby={`${uid}-heading`}
  oncancel={(event) => { event.preventDefault(); close(); }}
  onclick={(event) => { if (event.target === dialog) close(); }}>
  <div class="head"><h2 id={`${uid}-heading`}>Edit work item #{issueKey}</h2></div>
  <div class="body">
    {#if loading}<p role="status">Loading work item…</p>
    {:else}
      {#if error}<p role="alert">{error}</p>{/if}
      {#if !detail}<button type="button" onclick={() => void load()}>Retry loading</button>
      {:else if !detail.edit.available}<p role="status">{`Editing is unavailable (${detail.edit.reasonCode}).`}</p>
      {:else}
        <AiAssistance mode="whole" bind:prompt context={fieldContext} field="enhance" busy={aiBusy}
          disabled={saving || anyBusy || uncertain} stage={aiStage} error={aiError} canUndo={wholeUndo !== null}
          note={values.labels.length > COMPOSER_WHOLE_DRAFT_MAX_LABELS ? 'Whole-draft AI considers the first 10 labels. Your remaining selections will be preserved.' : ''}
          onGenerate={generateWhole} onResult={(result) => { candidate = result as DraftedIssueDto; }}
          onUndo={() => { values = copy(wholeUndo!); wholeUndo = null; }} />
        {#if candidate}
          <section aria-label="Review AI draft">
            <h3>Review AI draft</h3>
            {#if fields.some((f) => f.name === 'title')}<p>{`Current title: ${values.title}`}</p><p>{`Suggested title: ${candidate.title}`}</p>{/if}
            {#if descriptionField?.name === 'description'}<p>Current description:</p><pre>{values.description}</pre><p>{`Suggested description (${descriptionField.value.format}):`}</p><pre>{generatedDescription(candidate.body)}</pre>{/if}
            {#if labelField?.name === 'labels'}<p>{`Current labels: ${values.labels.join(', ')}`}</p><p>{`Suggested labels: ${candidate.labels.join(', ')}`}</p>{/if}
            <button type="button" onclick={applyCandidate} disabled={uncertain}>Apply reviewed draft</button>
            <button type="button" onclick={() => { candidate = null; }}>Keep editing</button>
          </section>
        {/if}
        {#each fields as field (field.name)}
          <div class="field">
            {#if field.name === 'title'}
              <label for={`${uid}-title`}>Title</label>
              <input id={`${uid}-title`} bind:value={values.title} maxlength={COMPOSER_TITLE_MAX_LENGTH} disabled={saving || aiBusy || busy.title || uncertain} />
              {#if field.required && !values.title.trim()}<p role="alert">Title is required.</p>{/if}
            {:else if field.name === 'description'}
              <label for={`${uid}-description`}>{`Description (${field.value.format})`}</label>
              <textarea id={`${uid}-description`} bind:value={values.description} maxlength={COMPOSER_BODY_MAX_LENGTH} rows="8" disabled={saving || aiBusy || busy.description || uncertain}></textarea>
              {#if field.required && !values.description.trim()}<p role="alert">Description is required.</p>{/if}
            {:else if field.name === 'labels'}
              <ChoicePicker label="Labels" options={field.options} bind:value={values.labels} allowNew={allowNewLabels}
                max={EDIT_DIALOG_LABELS_MAX} disabled={saving || aiBusy || busy.labels || uncertain} />
              {#if field.required && !values.labels.length}<p role="alert">Select at least one label.</p>{/if}
            {:else}
              <fieldset disabled={saving || aiBusy || busy.assignees || uncertain}><legend>Assignees</legend>
                {#each field.value.filter((person) => values.assignees.includes(person.id) && !field.options.some((option) => option.id === person.id)) as person (person.id)}
                  <label><input type="checkbox" checked onchange={() => {
                    values.assignees = values.assignees.filter((id) => id !== person.id);
                  }} />{` ${person.displayName} (unavailable)`}</label>
                {/each}
                {#each field.options as option (option.id)}
                  <label><input type="checkbox" checked={values.assignees.includes(option.id)} onchange={(e) => {
                    values.assignees = e.currentTarget.checked ? [...values.assignees, option.id] : values.assignees.filter((id) => id !== option.id);
                  }} />{` ${option.displayName}`}</label>
                {/each}
              </fieldset>
              {#if field.required && !values.assignees.length}<p role="alert">Select at least one assignee.</p>{/if}
            {/if}
            {#if field.generation === 'available'}
              <AiAssistance mode="field" field={field.name} context={fieldContext}
                {...(field.name === 'labels' ? { options: field.options } : field.name === 'assignees' ? { options: field.options.map((p) => p.id) } : {})}
                disabled={saving || aiBusy || uncertain} canUndo={fieldUndo[field.name] !== undefined}
                onGenerate={(s) => generateField(field.name, s)} onResult={(v) => applyField(field.name, v)}
                onUndo={() => undoField(field.name)} onBusyChange={(value) => { busy[field.name] = value; }} />
            {/if}
          </div>
        {/each}
        {#if conflict || uncertain}<button type="button" onclick={reload}>Reload from host</button>{/if}
      {/if}
    {/if}
    {#if confirmation}
      <div role="alert"><p>Discard unsaved edits?</p>
        <button type="button" onclick={() => { const action = confirmation; confirmation = null; if (action === 'close') onClose(); else void load(); }}>Discard edits</button>
        <button type="button" onclick={() => { confirmation = null; }}>Keep editing</button>
      </div>
    {/if}
  </div>
  <div class="actions">
    <button type="button" onclick={close} disabled={saving || aiBusy || anyBusy}>Cancel</button>
    <button type="button" class="primary" onclick={() => void save()} disabled={loading || saving || aiBusy || anyBusy || !changed || invalid || conflict || confirmation !== null}>{saving ? 'Saving…' : 'Save changes'}</button>
  </div>
</dialog>

<style>
  dialog { inline-size: min(760px, calc(100vw - 16px)); max-block-size: 90vh; padding: 0; border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); color: var(--ink); }
  dialog::backdrop { background: color-mix(in srgb, var(--ink) 18%, transparent); }
  .head, .body, .actions { padding: var(--space-4) var(--space-5); }
  .head { border-block-end: 1px solid var(--line); }
  .body, .field { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); overflow-wrap: anywhere; }
  .actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: var(--space-2); border-top: 1px solid var(--line); background: var(--canvas); }
  h2 { font-size: var(--text-section); }
  h2, p { margin: 0; }
  textarea, input { font: inherit; }
  pre { white-space: pre-wrap; overflow-wrap: anywhere; }
  fieldset { min-inline-size: 0; display: flex; flex-wrap: wrap; gap: var(--space-2); border: 1px solid var(--line); }
</style>
