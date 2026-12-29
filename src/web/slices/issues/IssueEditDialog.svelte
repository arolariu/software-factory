<script lang="ts">
  import { context, type Context } from '@opentelemetry/api';
  import { onMount, tick } from 'svelte';
  import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
  import type { DraftedIssueDto, DraftedIssueFieldDto, IssueDetailDto, IssueUpdatedDto, UpdateIssueDto } from '../../../shared/slices/issues/schemas.js';
  import { useShell } from '../../shell/context.js';
  import { accessProblem, PortalReadError, problemCode, readPortal } from '../../shell/http/client.js';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import { safeMarkdown } from '../../shell/ui/markdown.js';
  import DialogShell from '../../shell/feedback/DialogShell.svelte';
  import LineChanges from '../../shell/ui/LineChanges.svelte';
  import CopyButton from '../../shell/ui/CopyButton.svelte';
  import { submitKey, submitKeyLabel } from '../../shell/ui/keys.js';
  import { disabledReason } from '../../shell/ui/tooltip.svelte.js';
  import CharacterCount from './components/CharacterCount.svelte';
  import MarkdownField from './components/MarkdownField.svelte';
  import DraftReview from './components/DraftReview.svelte';
  import IssueConflict from './components/IssueConflict.svelte';
  import AiAssistance from './AiAssistance.svelte';
  import ChoicePicker from './ChoicePicker.svelte';
  import { changedFields, draftParts, editValues, sameField, undoConflicts, type EditChange, type Field, type Values } from './edit-values.js';
  import { fetchIssueDetail } from './api.js';
  import {
    COMPOSER_BODY_MAX_LENGTH,
    COMPOSER_DRAFT_BODY_MAX_LENGTH,
    COMPOSER_PROMPT_MAX_LENGTH,
    COMPOSER_TITLE_MAX_LENGTH,
    COMPOSER_WHOLE_DRAFT_MAX_LABELS,
    EDIT_DIALOG_LABELS_MAX,
  } from './constants.js';

  let { connectionId, issueKey, lifetime, onClose, onSaved, allowNewLabels = false, expired = false }: {
    connectionId: string; issueKey: string; lifetime: AbortSignal;
    allowNewLabels?: boolean;
    expired?: boolean;
    onClose: () => void; onSaved: (issue: IssueUpdatedDto['issue'], baselineRevision: string) => void;
  } = $props();
  type UndoTarget = 'whole' | Field;
  const uid = $props.id();
  const shell = useShell();
  const path = $derived(`/api/connections/${encodeURIComponent(connectionId)}/issues/${encodeURIComponent(issueKey)}`);
  let reviewing = $state(false);
  let rescue = $state(false);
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
  let generating = $state.raw<AbortSignal>();
  const aiBusy = $derived(!!generating);
  let aiError = $state('');
  type Candidate = (DraftedIssueDto | Pick<DraftedIssueDto, 'body'>) & { sourceBody: string };
  let candidate = $state.raw<Candidate | null>(null);
  let undoEdits = $state.raw<Partial<Record<UndoTarget, EditChange>>>({});
  let busy = $state<Record<Field, boolean>>({ title: false, description: false, labels: false, assignees: false });
  let pending: { key: string; id: string } | undefined;
  let controller = new AbortController();
  const signal = $derived(AbortSignal.any([lifetime, controller.signal]));
  const fields = $derived(detail?.edit.available ? detail.edit.fields : []);
  const labelField = $derived(fields.find((f) => f.name === 'labels'));
  const descriptionField = $derived(fields.find((f) => f.name === 'description'));
  const subject = $derived({ path, detail, owner: shell.drafts, scope: shell.scope, access: shell.accessVersion });
  let comparison = $state.raw<{ detail: IssueDetailDto; latest: Values; editable: Field[]; subject: typeof subject }>();
  let comparing = $state.raw<AbortController>();
  $effect.pre(() => {
    void subject;
    candidate = null;
    comparison = undefined;
  });
  const parts = $derived(draftParts(values.description));
  const fieldContext = $derived({
    issueKey, title: values.title.slice(0, COMPOSER_TITLE_MAX_LENGTH), body: parts.included,
    labels: [...values.labels], assignees: [...values.assignees],
  });
  function fieldChanged(field: Field) {
    return field === 'title' ? values.title.trim() !== baseline.title : !sameField(field, values, baseline);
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
  const saveBlock = $derived(expired ? 'The snapshot expired. Copy your changes before closing and syncing.' :
    !changed ? 'Change at least one field before saving.' :
    invalid ? 'Correct the highlighted fields before saving.' : conflict ? 'Reload the latest version before saving.' : null);
  const copy = (v: Values): Values => ({ ...v, labels: [...v.labels], assignees: [...v.assignees] });
  const generatedDescription = (text: string) => descriptionField?.name === 'description' && descriptionField.value.format === 'html' ? safeMarkdown(text) : text;

  onMount(() => {
    const release = shell.guardLeave?.(() => changed || !!candidate || saving || aiBusy || anyBusy);
    void load();
    return () => { release?.(); controller.abort(); };
  });

  async function load() {
    reviewing = rescue = false;
    loading = true;
    error = '';
    try {
      const result = await readPortal<IssueDetailDto>(`${path}?limit=1`, signal);
      signal.throwIfAborted();
      detail = result;
      const next = editValues(result);
      values = copy(next); baseline = copy(next);
      conflict = false; uncertain = false; candidate = null; undoEdits = {}; aiError = ''; pending = undefined;
    } catch {
      if (!signal.aborted) error = 'Could not load the work item. Try again.';
    } finally { loading = false; }
  }

  async function compare() {
    if (!conflict || uncertain || comparing || saving || aiBusy || anyBusy || confirmation) return;
    const requested = subject;
    const read = new AbortController();
    comparing = read;
    const lifetime = AbortSignal.any([signal, read.signal]);
    error = '';
    try {
      const result = await fetchIssueDetail(connectionId, issueKey, lifetime, '?limit=1');
      if (lifetime.aborted || requested !== subject) return;
      if (result.issue.key !== issueKey) throw new Error('Unexpected issue');
      const latest = editValues(result);
      const editable = result.issue.state === 'open' && result.edit.available ? result.edit.fields.filter((field) => {
        if (field.name === 'description') return field.value.format === descriptionField?.value.format;
        if (field.name === 'labels') return allowNewLabels || values.labels.every((label) => field.options.includes(label));
        if (field.name === 'assignees') return values.assignees.every((id) => field.options.some((p) => p.id === id));
        return true;
      }).map((field) => field.name) : [];
      comparison = { detail: result, latest, editable, subject: requested };
    } catch (failure) {
      if (lifetime.aborted || requested !== subject) return;
      const problem = accessProblem(failure);
      if (problem === 'AUTH_REQUIRED' || problem === 'ACCESS_DENIED') {
        detail = null;
        baseline = values = { title: '', description: '', labels: [], assignees: [] };
        undoEdits = {}; prompt = ''; candidate = null;
        error = 'Access changed. Reopen the issue after checking access.';
        onClose();
      } else error = 'Could not load the latest issue. Your edits are preserved.';
    } finally {
      if (comparing === read) comparing = undefined;
    }
  }

  function useReviewed(next: Values) {
    if (!comparison || comparison.subject !== subject || !comparison.detail.edit.available ||
        comparison.detail.issue.state !== 'open' || uncertain || signal.aborted) return;
    baseline = copy(comparison.latest);
    values = copy(next);
    detail = comparison.detail;
    comparison = undefined;
    conflict = rescue = false;
    undoEdits = {}; pending = undefined; error = aiError = '';
    reviewing = true;
  }

  function close() {
    if (comparing || comparison) { comparing?.abort(); comparing = comparison = undefined; return; }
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
    requestSignal.throwIfAborted();
    return readPortal<T>(url, requestSignal, {
      method: 'POST', headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
    }, parentCtx);
  }
  async function save() {
    if (!detail?.edit.available || saveBlock || loading || saving || confirmation || aiBusy || anyBusy) return;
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
    saving = true; error = ''; rescue = false;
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
      if (!signal.aborted) {
        undoEdits = {};
        onSaved(result.issue, detail.edit.revision);
      }
    } catch (e) {
      const code = problemCode(e);
      const terminal = writeStarted && e instanceof PortalReadError && e.effectFailed;
      rescue = e instanceof TypeError || (e instanceof PortalReadError && e.status === 401);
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
  async function generateWhole(requestSignal?: AbortSignal): Promise<Candidate | undefined> {
    const requested = subject;
    const sourceBody = values.description;
    const combined = requestSignal ? AbortSignal.any([signal, requestSignal]) : signal;
    generating = combined;
    aiError = '';
    const release = () => { if (generating === combined) generating = undefined; };
    combined.addEventListener('abort', release, { once: true });
    try {
      const result = await trackAction('ui.action.draft.generate', {
        'ui.component': 'IssueEditDialog',
        'connection.id': connectionId,
        'operation.name': 'enhance',
      }, () => post<DraftedIssueDto>(`/api/connections/${encodeURIComponent(connectionId)}/issues/draft`, {
        mode: 'enhance', ...(prompt.trim() && { prompt: prompt.trim() }), title: values.title.slice(0, COMPOSER_TITLE_MAX_LENGTH),
        body: parts.included, labels: values.labels.slice(0, COMPOSER_WHOLE_DRAFT_MAX_LABELS),
      }, combined));
      if (combined.aborted || requested !== subject) return undefined;
      if (!result.title?.trim() || result.title.length > COMPOSER_TITLE_MAX_LENGTH || !result.body?.trim() || result.body.length > COMPOSER_DRAFT_BODY_MAX_LENGTH ||
          !Array.isArray(result.labels) || (labelField?.name === 'labels' && result.labels.some((label) => !labelField.options.includes(label)))) {
        throw new Error('Invalid draft');
      }
      return { ...result, sourceBody };
    } catch {
      if (!combined.aborted) aiError = 'Could not generate a draft. Your edits are preserved; try again.';
      return undefined;
    } finally {
      combined.removeEventListener('abort', release);
      release();
    }
  }
  const suggestion = $derived({
    ...(candidate && 'title' in candidate && fields.some((f) => f.name === 'title') && { title: candidate.title }),
    ...(candidate && descriptionField && { body: generatedDescription(candidate.body) }),
    ...(candidate && 'labels' in candidate && labelField && {
      labels: [...new Set([...candidate.labels, ...values.labels.slice(COMPOSER_WHOLE_DRAFT_MAX_LABELS)])],
    }),
  });
  function applyCandidate(selected: ReadonlySet<Field>, body: string) {
    if (!candidate || signal.aborted || saving || uncertain || aiBusy || anyBusy) return;
    const before = copy(values);
    if (selected.has('title') && suggestion.title !== undefined) values.title = suggestion.title;
    if (selected.has('description')) values.description = body;
    if (selected.has('labels') && suggestion.labels) values.labels = suggestion.labels;
    recordEdit('title' in candidate ? 'whole' : 'description', before);
    candidate = null;
  }
  async function generateField(field: Field, requestSignal?: AbortSignal) {
    const requested = subject;
    const sourceBody = values.description;
    const result = await trackAction('ui.action.draft.enhance_field', {
      'ui.component': 'IssueEditDialog',
      'connection.id': connectionId,
      'operation.name': field,
    }, () => post<DraftedIssueFieldDto>(`/api/connections/${encodeURIComponent(connectionId)}/issues/draft-field`,
      { field, prompt: prompt.slice(0, COMPOSER_PROMPT_MAX_LENGTH), ...fieldContext }, AbortSignal.any([signal, requestSignal!])));
    if (requested !== subject || result.field !== field ||
      (field === 'description' && values.description !== sourceBody)) throw new Error('Invalid field');
    if (field === 'title' || field === 'description') {
      if (typeof result.value !== 'string' || !result.value.trim() || result.value.length > (field === 'title' ? COMPOSER_TITLE_MAX_LENGTH : COMPOSER_DRAFT_BODY_MAX_LENGTH)) throw new Error('Invalid value');
    } else if (!Array.isArray(result.value) || result.value.length > EDIT_DIALOG_LABELS_MAX) throw new Error('Invalid choices');
    return result.value;
  }
  function applyField(field: Field, result: unknown) {
    candidate = null;
    if (field === 'description' && typeof result === 'string' && parts.omitted) {
      candidate = { body: result, sourceBody: values.description };
      return;
    }
    const before = copy(values);
    if ((field === 'title' || field === 'description') && typeof result === 'string') {
      values[field] = field === 'description' ? generatedDescription(result) : result;
    } else if ((field === 'labels' || field === 'assignees') && Array.isArray(result) && result.every((v) => typeof v === 'string')) {
      values[field] = [...result];
    }
    recordEdit(field, before);
  }
  function recordEdit(target: UndoTarget, before: Values) {
    const applied = copy(values);
    const replaced = changedFields(before, applied);
    if (!replaced.length) return;
    const next = { ...undoEdits };
    for (const field of replaced) delete next[field];
    next[target] = { before, applied, fields: replaced };
    undoEdits = next;
  }
  async function undo(target: UndoTarget) {
    const records = undoEdits;
    const edit = records[target];
    const locked = () => loading || saving || uncertain || aiBusy || (target === 'whole' ? anyBusy : busy[target]);
    if (!edit || !detail?.edit.available || signal.aborted || locked()) return;
    const current = copy(values);
    const conflicts = undoConflicts(edit, current).filter((field) => {
      // A follow-up suggestion applied directly to the whole edit is still AI work until edited.
      const followUp = records[field];
      return target !== 'whole' || !followUp || !sameField(field, followUp.before, edit.applied) ||
        !sameField(field, followUp.applied, current);
    });
    // AiAssistance removes Undo on success, leaving its adjacent Generate action.
    const fallback = document.activeElement?.previousElementSibling;
    if (conflicts.length) {
      const subject = path, revision = detail.edit.revision, reviewedSignal = signal;
      const id = connectionId, owner = shell.drafts, connection = owner.forConnection(id);
      const scope = shell.scope, access = shell.accessVersion;
      const confirmed = await shell.confirm?.({
        title: target === 'whole' ? 'Undo AI changes?' : `Revert ${target}?`,
        message: `Restoring the previous values will discard your later edits to ${conflicts.join(', ')}.`,
        tone: 'danger', cancelLabel: 'Keep editing', confirmLabel: 'Discard changes',
      });
      if (!confirmed || reviewedSignal.aborted || owner !== shell.drafts || connection !== owner.forConnection(id)) return;
      if (signal !== reviewedSignal || subject !== path || !detail?.edit.available || revision !== detail.edit.revision ||
          scope !== shell.scope || access !== shell.accessVersion || locked() ||
          records !== undoEdits || changedFields(current, values).length) {
        aiError = 'The work item or your edits changed. Review the fields before undoing.';
        return;
      }
    }
    const next = { ...records };
    delete next[target];
    for (const field of edit.fields) {
      if (sameField(field, values, edit.before)) continue;
      if (field === 'labels' || field === 'assignees') values[field] = [...edit.before[field]];
      else values[field] = edit.before[field];
      delete next[field];
    }
    undoEdits = next;
    aiError = '';
    await tick();
    if (!signal.aborted && document.activeElement === document.body && fallback instanceof HTMLButtonElement) fallback.focus();
  }
</script>

<DialogShell open title={`Edit work item #${issueKey}`} width="940px" closeLabel={null} busy={saving || aiBusy || anyBusy} onClose={close}>
  <div class="body">
    {#if loading}<p role="status">Loading work item…</p>
    {:else}
      {#if error}<p role="alert">{error}</p>{/if}
      {#if expired}<p role="status">{saveBlock}</p>{/if}
      {#if rescue || expired}
        <div>
          <CopyButton text={() => `${values.title}\n\n${values.description}`} label="Copy unsaved text" />
          {#if rescue}<a href="/settings" target="_blank" rel="noopener noreferrer">Open sign-in{shell.desktop.platform ? '' : ' in a new tab'}</a>{/if}
        </div>
      {/if}
      {#if comparing}<p role="status">Loading latest issue…</p>
      {:else if comparison}
        <IssueConflict original={baseline} mine={values} latest={comparison.latest} editable={comparison.editable}
          readOnly={!comparison.detail.edit.available || comparison.detail.issue.state !== 'open'}
          onApply={useReviewed} onCancel={() => { comparison = undefined; }} />
      {:else if !detail}<button type="button" onclick={() => void load()}>Retry loading</button>
      {:else if !detail.edit.available}<p role="status">{`Editing is unavailable (${detail.edit.reasonCode}).`}</p>
      {:else}
        <AiAssistance mode="whole" bind:prompt context={fieldContext} field="enhance" busy={aiBusy}
          disabled={saving || anyBusy || uncertain} error={aiError} canUndo={!!undoEdits.whole}
          note={values.labels.length > COMPOSER_WHOLE_DRAFT_MAX_LABELS ? 'Whole-draft AI considers the first 10 labels. Your remaining selections will be preserved.' : ''}
          onGenerate={generateWhole} onResult={(result) => { candidate = result as Candidate; }}
          onUndo={() => void undo('whole')} />
        {#if candidate}
          {#key candidate}
            <DraftReview current={{ title: values.title, body: values.description, labels: values.labels }} sourceBody={candidate.sourceBody} {suggestion}
              html={descriptionField?.value.format === 'html'} disabled={saving || uncertain || aiBusy || anyBusy}
              onApply={applyCandidate} onCancel={() => { candidate = null; }} />
          {/key}
        {/if}
        {#each fields as field (field.name)}
          <div class="field">
            {#if field.name === 'title'}
              <label for={`${uid}-title`}>Title</label>
              <CharacterCount value={values.title} limit={COMPOSER_TITLE_MAX_LENGTH} />
              <input id={`${uid}-title`} bind:value={values.title} maxlength={COMPOSER_TITLE_MAX_LENGTH} disabled={saving || aiBusy || busy.title || uncertain} />
              {#if field.required && !values.title.trim()}<p role="alert">Title is required.</p>{/if}
            {:else if field.name === 'description'}
              {@const label = `Description (${field.value.format})`}
              {@const disabled = saving || aiBusy || busy.description || uncertain}
              {#if field.value.format === 'markdown'}
                <MarkdownField id={`${uid}-description`} {label} bind:value={values.description} {disabled}
                  onSubmit={() => void save()} />
              {:else}
                <label for={`${uid}-description`}>{label}</label>
                <CharacterCount value={values.description} limit={COMPOSER_BODY_MAX_LENGTH} />
                {#if parts.omitted}<span class="muted" data-numeric>AI context: {parts.included.length} included · {parts.omitted.length} omitted from the end</span>{/if}
                <textarea id={`${uid}-description`} bind:value={values.description} maxlength={COMPOSER_BODY_MAX_LENGTH}
                  rows="8" {disabled} onkeydown={(event) => submitKey(event, () => void save())}></textarea>
              {/if}
              {#if field.required && !values.description.trim()}<p role="alert">Description is required.</p>{/if}
            {:else if field.name === 'labels'}
              <ChoicePicker label="Labels" options={field.options} bind:value={values.labels} allowNew={allowNewLabels}
                max={EDIT_DIALOG_LABELS_MAX} disabled={saving || aiBusy || busy.labels || uncertain} />
              {#if field.required && !values.labels.length}<p role="alert">Select at least one label.</p>{/if}
            {:else}
              {@const people = new Map([...field.value, ...field.options].map((person) => [person.id, person.displayName]))}
              <ChoicePicker label="Assignees" options={field.options.map((person) => person.id)} displayName={(id) => people.get(id) ?? id}
                bind:value={values.assignees} max={EDIT_DIALOG_LABELS_MAX} disabled={saving || aiBusy || busy.assignees || uncertain} />
              {#if field.required && !values.assignees.length}<p role="alert">Select at least one assignee.</p>{/if}
            {/if}
            {#if field.generation === 'available'}
              <AiAssistance mode="field" field={field.name} context={fieldContext}
                {...(field.name === 'labels' ? { options: field.options } : field.name === 'assignees' ? { options: field.options.map((p) => p.id) } : {})}
                disabled={saving || aiBusy || uncertain} canUndo={!!undoEdits[field.name]}
                onGenerate={(s) => generateField(field.name, s)} onResult={(v) => applyField(field.name, v)}
                onUndo={() => void undo(field.name)} onBusyChange={(value) => { busy[field.name] = value; }} />
            {/if}
          </div>
        {/each}
        {#if changed}
          <button type="button" aria-expanded={reviewing} onclick={() => { reviewing = !reviewing; }}>
            {reviewing ? 'Hide changes' : 'Review changes'}
          </button>
          {#if reviewing}
            {#each fields.filter((field) => fieldChanged(field.name)) as field}
              {#if field.name === 'title' || field.name === 'description'}
                <LineChanges label={`${field.name} changes`} before={baseline[field.name]} after={values[field.name]} />
              {:else}
                {@const name = field.name}
                {@const people = field.name === 'assignees' ? [...field.value, ...field.options] : []}
                <div class="changes" role="group" aria-label={name === 'labels' ? 'Label changes' : 'Assignee changes'}>
                  <strong>{name === 'labels' ? 'Labels' : 'Assignees'}</strong>
                  {#each new Set([...baseline[name], ...values[name]]) as item}
                    {#if baseline[name].includes(item) !== values[name].includes(item)}
                      <span class="chip">{values[name].includes(item) ? '+' : '-'} {people.find((p) => p.id === item)?.displayName ?? item}</span>
                    {/if}
                  {/each}
                </div>
              {/if}
            {/each}
          {/if}
        {/if}
        {#if conflict && !uncertain}
          <button type="button" disabled={aiBusy || anyBusy || !!confirmation} onclick={compare}>Compare with latest</button>
        {/if}
        {#if conflict || uncertain}<button type="button" onclick={reload}>Reload from host</button>{/if}
      {/if}
    {/if}
    {#if confirmation}
      <div role="alert"><p>Discard unsaved edits?</p>
        <button class="danger-solid" type="button" onclick={() => { const action = confirmation; confirmation = null; if (action === 'close') onClose(); else void load(); }}>Discard edits</button>
        <button type="button" onclick={() => { confirmation = null; }}>Keep editing</button>
      </div>
    {/if}
  </div>
  {#snippet footer()}
    <kbd>{submitKeyLabel}</kbd>
    <button type="button" onclick={close} disabled={saving || aiBusy || anyBusy}>Cancel</button>
    <button type="button" class="primary" onclick={() => void save()} {@attach disabledReason(() => saveBlock)}
      disabled={expired || loading || saving || aiBusy || anyBusy || confirmation !== null}>{saving ? 'Saving…' : 'Save changes'}</button>
  {/snippet}
</DialogShell>

<style>
  .body { padding: var(--space-4) var(--space-5); }
  .body, .field { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-2); overflow-wrap: anywhere; }
  .changes { display: flex; flex-wrap: wrap; gap: var(--space-2); }
  p { margin: 0; }
  textarea, input { font: inherit; }
</style>
