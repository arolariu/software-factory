<script module lang="ts">
  interface AgentFields {
    mode: 'structured' | 'raw'; rawMd: string; name: string; description: string; phase: AgentPhase;
    modelMode: 'factory' | 'custom'; customModel: string; skillsText: string; toolsText: string; body: string; note: string;
  }
  export class AgentBuffer {
    readonly fields: AgentFields;
    readonly agentMd: string;
    constructor(fields: AgentFields, agentMd: string) {
      this.fields = fields;
      this.agentMd = agentMd;
    }
  }
</script>

<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import {
    AgentInvalid,
    agentPhases,
    parseAgentMd,
    serializeAgentMd,
  } from '../../../shared/slices/agents/format.js';
  import type { AgentPhase } from '../../../shared/slices/agents/schemas.js';
  import { problemCode, problemFields } from '../../shell/http/client.js';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import { studioSave } from '../../shell/ui/keys.js';
  import { safeMarkdown } from '../../shell/ui/markdown.js';
  import { readFrontmatter } from '../skills/frontmatter.js';
  import FrontmatterNotice from '../skills/FrontmatterNotice.svelte';
  import { fieldMessage, generateAgent, skillNames } from './api.js';
  import NameCompletion from './NameCompletion.svelte';
  import { AGENT_PHASE_EDITOR_LABELS, AGENT_STARTER_BODY } from './constants.js';

  const {
    agentMd: initialMd,
    note: openedNote = '',
    saving,
    lockName = false,
    allowGeneration = false,
    focusGeneration = false,
    buffer,
    onleave,
    ondirty,
    submitLabel = 'Save',
    onsave,
    oncancel,
  }: {
    agentMd?: string;
    note?: string;
    saving: boolean;
    lockName?: boolean;
    allowGeneration?: boolean;
    focusGeneration?: boolean;
    buffer?: AgentBuffer | undefined;
    onleave?: (buffer: AgentBuffer) => void;
    ondirty?: ((dirty: boolean) => void) | undefined;
    submitLabel?: string;
    onsave: (agentMd: string, note: string) => void;
    oncancel: () => void;
  } = $props();

  const starterBody = AGENT_STARTER_BODY;
  const phaseLabels = AGENT_PHASE_EDITOR_LABELS;

  const uid = $props.id();
  // svelte-ignore state_referenced_locally
  const initialParsed = (() => {
    if (!initialMd) return null;
    try {
      return parseAgentMd(initialMd);
    } catch {
      return null;
    }
  })();

  // svelte-ignore state_referenced_locally
  let mode = $state<'structured' | 'raw'>(!initialMd || initialParsed ? 'structured' : 'raw');
  // svelte-ignore state_referenced_locally
  let rawMd = $state(initialMd ?? '');
  let name = $state(initialParsed?.name ?? '');
  let description = $state(initialParsed?.description ?? '');
  let phase = $state<AgentPhase>(initialParsed?.phase ?? 'general');
  let modelMode = $state<'factory' | 'custom'>(initialParsed?.model ? 'custom' : 'factory');
  let customModel = $state(initialParsed?.model ?? '');
  let skillsText = $state(initialParsed?.skills.join(', ') ?? '');
  let toolsText = $state(initialParsed?.tools.join(', ') ?? '');
  // svelte-ignore state_referenced_locally
  let body = $state(initialParsed ? initialParsed.body : (initialMd ? '' : starterBody));
  // svelte-ignore state_referenced_locally
  let note = $state(openedNote);
  let modeError = $state<string[]>([]);
  let previewing = $state(false);

  let aiPrompt = $state('');
  let aiPromptEl = $state<HTMLTextAreaElement>();
  let generationController = $state<AbortController | undefined>();
  const generating = $derived(generationController !== undefined);
  let generationStatus = $state('');
  let generationError = $state('');
  let generationFields = $state<string[]>([]);
  let previousDraft = $state<AgentFields>();
  let destroyed = false;
  const references = new AbortController();
  let names: Promise<string[]> | undefined;
  const lookup = () => names ??= skillNames(references.signal);

  const generationProblems: Record<string, string> = {
    AUTH_REQUIRED: 'Sign in again, then try generating. Your description and draft are unchanged.',
    ACCESS_DENIED: 'Only the instance owner can generate an agent. Your description and draft are unchanged.',
    COPILOT_REAUTH_REQUIRED: 'Reconnect Copilot in Settings, then try again. Your description and draft are unchanged.',
    INVALID_AGENT: 'Copilot returned a proposal that needs changes. Review the field guidance below, or edit manually.',
    RATE_LIMITED: 'Copilot is rate-limited right now. Wait and try again, or continue editing manually.',
    TEMPORARILY_UNAVAILABLE: 'Generation timed out or is temporarily unavailable. Try again, or continue editing manually.',
    PROVIDER_ERROR: 'Copilot could not generate an agent right now. Try again, or continue editing manually.',
    GENERATION_RESPONSE_INVALID: 'The generation response could not be read. Try again, or continue editing manually.',
  };

  onDestroy(() => {
    destroyed = true;
    references.abort();
    generationController?.abort();
    onleave?.(new AgentBuffer({
      mode, rawMd, name, description, phase, modelMode, customModel, skillsText, toolsText, body, note,
    }, currentAgentMd()));
  });

  $effect(() => {
    if (focusGeneration && aiPromptEl) aiPromptEl.focus();
  });

  const parseCsv = (value: string) =>
    value.split(',').map((item) => item.trim()).filter(Boolean);

  const original = untrack(currentAgentMd);
  // svelte-ignore state_referenced_locally (Restore a parked buffer only after capturing the saved baseline.)
  if (buffer) restore(buffer.fields);
  const source = $derived(currentAgentMd());
  const dirty = $derived(source !== original || !!note);
  const problems = $derived(dirty ? readFrontmatter(source, 'agent').problems : []);

  $effect(() => { ondirty?.(dirty); });

  const inspectedFields = $derived(mode === 'raw' ? [
    { id: `${uid}-raw`, label: 'Source', text: rawMd, update: (value: string) => rawMd = value },
  ] : [
    { id: `${uid}-name`, label: 'Name', text: name, update: (value: string) => name = value },
    { id: `${uid}-description`, label: 'Description', text: description, update: (value: string) => description = value },
    ...modelMode === 'custom' ? [
      { id: `${uid}-model`, label: 'Model', text: customModel, update: (value: string) => customModel = value },
    ] : [],
    { id: `${uid}-skills`, label: 'Skills', text: skillsText, update: (value: string) => skillsText = value },
    { id: `${uid}-tools`, label: 'Tools', text: toolsText, update: (value: string) => toolsText = value },
    { id: `${uid}-body`, label: 'Instructions', text: body, update: (value: string) => body = value },
  ]);

  function buildFromStructured(): string {
    return serializeAgentMd({
      name,
      description,
      phase,
      model: modelMode === 'custom' && customModel.trim() ? customModel.trim() : null,
      skills: parseCsv(skillsText),
      tools: parseCsv(toolsText),
      body,
    });
  }

  function applyParsedToStructured(md: string): boolean {
    try {
      const parsed = parseAgentMd(md);
      name = parsed.name;
      description = parsed.description;
      phase = parsed.phase;
      modelMode = parsed.model ? 'custom' : 'factory';
      customModel = parsed.model ?? '';
      skillsText = parsed.skills.join(', ');
      toolsText = parsed.tools.join(', ');
      body = parsed.body;
      modeError = [];
      return true;
    } catch (error) {
      if (error instanceof AgentInvalid) {
        modeError = error.fields.map((field) => fieldMessage(field));
      } else {
        modeError = ['Frontmatter could not be parsed.'];
      }
      return false;
    }
  }

  function switchMode(next: 'structured' | 'raw') {
    if (next === mode) return;
    if (next === 'raw') {
      rawMd = buildFromStructured();
      modeError = [];
      mode = 'raw';
    } else if (applyParsedToStructured(rawMd)) {
      mode = 'structured';
    }
  }

  function currentAgentMd(): string {
    return mode === 'structured' ? buildFromStructured() : rawMd;
  }

  function currentPreviewBody(): string {
    if (mode === 'structured') return body;
    try {
      return parseAgentMd(rawMd).body;
    } catch {
      return rawMd;
    }
  }

  async function generate() {
    const controller = new AbortController();
    generationController = controller;
    generationStatus = 'Generating a validated .agent.md proposal…';
    generationError = '';
    generationFields = [];
    try {
      const proposal = await trackAction('ui.action.capability.agent_ai_generate', {
        'ui.component': 'AgentEditor', 'capability.kind': 'agent', 'capability.action': 'ai_generate',
      }, () => generateAgent(aiPrompt, controller.signal));
      if (controller.signal.aborted || destroyed) return;
      previousDraft = {
        mode, rawMd, name, description, phase, modelMode, customModel, skillsText, toolsText, body, note,
      };
      rawMd = proposal;
      applyParsedToStructured(proposal);
      generationStatus = 'Proposal loaded into editor. Review it and choose Save to commit.';
    } catch (error) {
      if (destroyed) return;
      if (controller.signal.aborted) {
        generationStatus = 'Generation cancelled. Your description and draft are unchanged.';
      } else {
        generationError = generationProblems[problemCode(error) ?? ''] ??
          'Generation could not be completed. Try again, or continue editing manually.';
        generationFields = problemFields(error).map((field) => fieldMessage(field));
        generationStatus = '';
      }
    } finally {
      if (!destroyed) generationController = undefined;
    }
  }

  function cancelGeneration(controller: AbortController) {
    controller.abort();
    generationStatus = 'Generation cancelled. Your description and draft are unchanged.';
  }

  function restore(draft: AgentFields) {
    mode = draft.mode;
    rawMd = draft.rawMd;
    name = draft.name;
    description = draft.description;
    phase = draft.phase;
    modelMode = draft.modelMode;
    customModel = draft.customModel;
    skillsText = draft.skillsText;
    toolsText = draft.toolsText;
    body = draft.body;
    note = draft.note;
  }

  function undoGeneration(draft: AgentFields) {
    restore(draft);
    previousDraft = undefined;
    modeError = [];
    generationStatus = 'Restored the draft from before the latest AI replacement.';
    generationError = '';
    generationFields = [];
  }
</script>

<form class="editor" use:studioSave onsubmit={(event) => {
  event.preventDefault();
  onsave(source, note);
}}>
  <div class="mode-bar">
    <div class="segmented" role="group" aria-label="Editor format">
      <button type="button" aria-pressed={mode === 'structured'} onclick={() => switchMode('structured')}>Structured form</button>
      <button type="button" aria-pressed={mode === 'raw'} onclick={() => switchMode('raw')}>Raw .agent.md</button>
    </div>
    <span class="muted hint">Both views stay synced 1:1 on save.</span>
    {#if dirty}<span class="dirty muted">Unsaved changes</span>{/if}
  </div>

  {#if modeError.length > 0}
    <div class="notice" role="alert">
      <p>Fix these issues in Raw .agent.md before switching back to Structured form:</p>
      <ul>{#each modeError as message, index (index)}<li>{message}</li>{/each}</ul>
    </div>
  {/if}

  {#if allowGeneration}
    <section class="generation" aria-label="Generate an agent with AI">
      <h4>Generate with AI</h4>
      <label for={`${uid}-ai-prompt`}>Describe the custom agent you want Copilot to create</label>
      <textarea
        id={`${uid}-ai-prompt`}
        bind:this={aiPromptEl}
        bind:value={aiPrompt}
        rows="3"
        maxlength="8000"
        disabled={saving}
        placeholder="Example: Create a review agent focused on Svelte 5 accessibility, focus rings, and Production Proof tokens."
      ></textarea>
      <p class="muted">Copilot returns a validated .agent.md proposal. Nothing commits until you choose Save.</p>
      <div class="controls">
        <button type="button" class="primary" disabled={saving || generating || !aiPrompt.trim()} onclick={() => void generate()}>
          Generate with AI
        </button>
        {#if generationController}
          {@const controller = generationController}
          <button type="button" onclick={() => cancelGeneration(controller)}>Cancel generation</button>
        {/if}
        {#if previousDraft}
          {@const draft = previousDraft}
          <button type="button" disabled={saving} onclick={() => undoGeneration(draft)}>Undo AI replacement</button>
        {/if}
      </div>
      {#if generating}
        <p role="status" aria-live="polite">{generationStatus}</p>
      {:else if generationStatus}
        <p role="status">{generationStatus}</p>
      {/if}
      {#if generationError}
        <div role="alert">
          <p>{generationError}</p>
          {#if generationFields.length}<ul>{#each generationFields as message, index (index)}<li>{message}</li>{/each}</ul>{/if}
        </div>
      {/if}
    </section>
  {/if}

  {#if mode === 'structured'}
    <div class="form-grid">
      <div class="field">
        <label for={`${uid}-name`}>Agent name (slug)</label>
        <input
          id={`${uid}-name`}
          class="mono"
          bind:value={name}
          readonly={lockName}
          required
          maxlength="64"
          autocomplete="off"
          spellcheck="false"
          placeholder="security-auditor"
        />
        <span class="muted hint">
          {lockName ? 'Name stays fixed across versions. Duplicate to rename.' : `Stored as agents/${name.trim() || '<slug>'}.agent.md`}
        </span>
      </div>

      <div class="field">
        <label for={`${uid}-phase`}>Run phase affinity</label>
        <select id={`${uid}-phase`} bind:value={phase} disabled={saving}>
          {#each agentPhases as option (option)}
            <option value={option}>{phaseLabels[option]}</option>
          {/each}
        </select>
        <span class="muted hint">Associate with a run phase or keep as General.</span>
      </div>

      <div class="field full">
        <label for={`${uid}-description`}>Description</label>
        <input
          id={`${uid}-description`}
          bind:value={description}
          required
          maxlength="1024"
          disabled={saving}
          placeholder="Concise summary of what this agent inspects or delivers."
        />
      </div>

      <div class="field">
        <label for={`${uid}-model-mode`}>Model policy</label>
        <select id={`${uid}-model-mode`} bind:value={modelMode} disabled={saving}>
          <option value="factory">Use factory-configured model (Settings)</option>
          <option value="custom">Pin a specific model ID</option>
        </select>
        {#if modelMode === 'custom'}
          <input
            id={`${uid}-model`}
            class="mono"
            aria-label="Pinned model ID"
            bind:value={customModel}
            maxlength="128"
            disabled={saving}
            spellcheck="false"
            placeholder="claude-sonnet-4.6"
          />
        {:else}
          <span class="muted hint">Follows the model configured in Settings → Copilot models.</span>
        {/if}
      </div>

      <div class="field">
        <label for={`${uid}-skills`}>Attached skills (comma-separated)</label>
        <NameCompletion id={`${uid}-skills`} {lookup} bind:value={skillsText} disabled={saving} />
        <label class="sub-label" for={`${uid}-tools`}>Tools (comma-separated)</label>
        <input id={`${uid}-tools`} bind:value={toolsText} disabled={saving} autocomplete="off" spellcheck="false"
          aria-describedby={`${uid}-tools-help`} />
        <span class="muted hint" id={`${uid}-tools-help`}>Tool names do not grant access.</span>
      </div>

      <div class="field full">
        <div class="field-head">
          <label for={`${uid}-body`}>System instructions (Markdown)</label>
          <button type="button" aria-pressed={previewing} onclick={() => (previewing = !previewing)}>
            {previewing ? 'Hide preview' : 'Preview Markdown'}
          </button>
        </div>
        <textarea id={`${uid}-body`} class="code-area" bind:value={body} rows="12" spellcheck="false" disabled={saving}></textarea>
      </div>
    </div>
  {:else}
    <div class="field">
      <div class="field-head">
        <label for={`${uid}-raw`}>.agent.md source</label>
        <button type="button" aria-pressed={previewing} onclick={() => (previewing = !previewing)}>
          {previewing ? 'Hide preview' : 'Preview Markdown'}
        </button>
      </div>
      <textarea id={`${uid}-raw`} class="code-area" bind:value={rawMd} rows="18" spellcheck="false" disabled={saving}></textarea>
    </div>
  {/if}

  <FrontmatterNotice fields={inspectedFields} {problems} {saving} />
  {#if previewing}
    <section class="preview" aria-label="Markdown preview">{@html safeMarkdown(currentPreviewBody())}</section>
  {/if}

  <div class="field">
    <label for={`${uid}-note`}>Commit note (git history)</label>
    <input id={`${uid}-note`} bind:value={note} maxlength="500" autocomplete="off" disabled={saving} placeholder="Describe what changed in this revision" />
  </div>

  <div class="controls">
    <button class="primary" type="submit" data-save={dirty && !problems.length && !generationController ? '' : undefined} disabled={saving}>{submitLabel}</button>
    <button type="button" onclick={oncancel}>Cancel</button>
  </div>
</form>

<style>
  .editor { display: grid; gap: var(--space-4); }
  .mode-bar { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-3); }
  .segmented { display: inline-flex; border: 1px solid var(--stroke); border-radius: var(--radius); overflow: hidden; }
  .segmented button {
    border: 0;
    border-radius: 0;
    background: var(--surface);
    color: var(--muted);
    padding: 4px var(--space-4);
  }
  .segmented button + button { border-inline-start: 1px solid var(--line); }
  .segmented button[aria-pressed='true'] { background: var(--selection); color: var(--action-hover); }
  .generation {
    display: grid;
    gap: var(--space-3);
    padding: var(--space-4);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
  }
  .generation h4 { margin: 0; font-size: var(--text-section); }
  .generation p { margin: 0; }
  .form-grid { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-4); }
  .field { display: grid; gap: var(--space-1); align-content: start; }
  .field.full { grid-column: 1 / -1; }
  .field-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  label { color: var(--muted); font-weight: 600; font-size: var(--text-body); }
  .sub-label { margin-block-start: var(--space-2); }
  .hint { font-size: var(--text-label); }
  .mono { font-family: var(--mono); }
  .code-area {
    inline-size: 100%;
    min-block-size: 14rem;
    padding: .55rem .65rem;
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    font: var(--text-body)/1.5 var(--mono);
    resize: vertical;
  }
  textarea { inline-size: 100%; resize: vertical; }
  .preview {
    padding: .65rem .9rem;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    overflow-wrap: anywhere;
  }
  .notice p { margin: 0; }
  .notice ul { margin: .4rem 0 0; padding-inline-start: 1.2rem; }
  .controls { display: flex; flex-wrap: wrap; gap: var(--space-3); }
  @media (max-width: 720px) { .form-grid { grid-template-columns: 1fr; } }
</style>
