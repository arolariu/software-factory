<script module lang="ts">
  export const asLf = (text: string) => text.replace(/\r\n?/g, '\n');
  const count = (text: string, part: string) => text.split(part).length - 1;

  export function hasSkillEdits(files: readonly SkillFile[], baseline: readonly SkillFile[], note: string) {
    return !!note || files.length !== baseline.length || files.some((file, index) => {
      const before = baseline[index];
      return !before || file.path !== before.path || ('text' in file
        ? !('text' in before) || file.text !== before.text
        : !('base64' in before) || file.base64 !== before.base64);
    });
  }

  // Textareas return LF. An undo restores the opened bytes, even for mixed line endings.
  export function skillMdText(opened: readonly SkillFile[], path: string, value: string): string {
    const original = opened.find((file) => file.path === path);
    if (!original || !('text' in original)) return value;
    const text = asLf(value);
    if (text === asLf(original.text)) return original.text;
    const crlf = 2 * count(original.text, '\r\n') > count(original.text, '\n');
    return crlf ? text.replaceAll('\n', '\r\n') : text;
  }
</script>

<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import type { SkillFile } from '../../../shared/slices/skills/schemas.js';
  import { problemCode, problemFields } from '../../shell/http/client.js';
  import { trackAction } from '../../shell/telemetry/actions.js';
  import { studioSave } from '../../shell/ui/keys.js';
  import { safeMarkdown } from '../../shell/ui/markdown.js';
  import { fieldMessage, generateSkill, pickSkillFiles, readSelection, toSkillFiles } from './api.js';
  import { readFrontmatter } from './frontmatter.js';
  import FrontmatterNotice from './FrontmatterNotice.svelte';

  const { files, baseline, originals, note: openedNote = '', saving, onsave, oncancel, onbuffer, allowGeneration = false, submitLabel = 'Save' }: {
    files: SkillFile[];
    baseline?: readonly SkillFile[];
    originals?: SkillFile[];
    note?: string;
    saving: boolean;
    onsave: (files: SkillFile[], note: string) => void;
    oncancel: () => void;
    onbuffer?: (files: SkillFile[], note: string, originals: SkillFile[]) => void;
    allowGeneration?: boolean;
    submitLabel?: string;
  } = $props();

  // Frontmatter runs from an opening `---` line to the next `---` or `...` line, as the server splits SKILL.md.
  const frontmatter = /^\uFEFF?---\r?\n(?:[^\n]*\n)*?(?:---|\.\.\.)\r?(?:\n|$)/;
  const id = $props.id();
  // The editor keeps its own draft, so it only reads the files and note it opens with. SKILL.md is always text: the server refuses it
  // as base64.
  const initial = untrack(() => files);
  let opened = $state(untrack(() => originals ?? initial));
  let skillMd = $state(initial.flatMap((file) => file.path === 'SKILL.md' && 'text' in file ? [file.text] : []).join(''));
  let others = $state(initial.filter((file) => file.path !== 'SKILL.md'));
  // svelte-ignore state_referenced_locally
  let note = $state(openedNote);
  let previewing = $state(false);
  let description = $state('');
  let generationController = $state<AbortController | undefined>();
  const generating = $derived(generationController !== undefined);
  let generationStatus = $state('');
  let generationError = $state('');
  let generationFields = $state<string[]>([]);
  let previousDraft = $state<{ skillMd: string; others: SkillFile[]; opened: SkillFile[]; note: string }>();
  let destroyed = false;

  const generationProblems: Record<string, string> = {
    AUTH_REQUIRED: 'Sign in again, then try generating. Your description and draft are unchanged.',
    ACCESS_DENIED: 'Only the instance owner can generate a skill. Your description and draft are unchanged.',
    COPILOT_REAUTH_REQUIRED: 'Reconnect Copilot in Settings, then try again. Your description and draft are unchanged.',
    INVALID_SKILL: 'Copilot returned a proposal that needs changes. Review the field guidance below, or edit SKILL.md manually.',
    RATE_LIMITED: 'Copilot is rate-limited right now. Wait and try again, or continue editing manually.',
    TEMPORARILY_UNAVAILABLE: 'Generation timed out or is temporarily unavailable. Try again, or continue editing manually.',
    PROVIDER_ERROR: 'Copilot couldn’t generate a skill just now. Try again, or continue editing manually.',
    GENERATION_RESPONSE_INVALID: 'The generation response could not be read. Try again, or continue editing manually.',
  };

  onDestroy(() => {
    destroyed = true;
    generationController?.abort();
  });

  // A file added under a path the skill already has replaces it.
  async function add(input: HTMLInputElement) {
    const picked = pickSkillFiles(input.files!);
    input.value = '';
    const added = toSkillFiles(await readSelection(picked));
    opened = [...opened.filter((file) => !added.some((next) => next.path === file.path)), ...added];
    others = [...others.filter((file) => !added.some((next) => next.path === file.path)), ...added];
  }

  function buffer(): SkillFile[] {
    const result = [...others];
    const index = initial.findIndex((file) => file.path === 'SKILL.md');
    result.splice(Math.max(0, index), 0, { path: 'SKILL.md', text: skillMdText(opened, 'SKILL.md', skillMd) });
    return result;
  }

  const draft = $derived(buffer());
  const dirty = $derived(hasSkillEdits(draft, baseline ?? initial, note));
  const problems = $derived(dirty ? readFrontmatter(skillMd).problems : []);

  $effect(() => {
    const next = draft;
    const changeNote = note;
    untrack(() => onbuffer?.(next, changeNote, opened));
  });

  async function generate() {
    const controller = new AbortController();
    generationController = controller;
    generationStatus = 'Generating a validated proposal…';
    generationError = '';
    generationFields = [];
    try {
      const proposal = await trackAction('ui.action.capability.skill_ai_generate', {
        'ui.component': 'SkillEditor', 'capability.kind': 'skill', 'capability.action': 'ai_generate',
      }, () => generateSkill(description, controller.signal));
      if (controller.signal.aborted || destroyed) return;
      previousDraft = { skillMd, others, opened, note };
      skillMd = proposal;
      generationStatus = 'Proposal added to SKILL.md. Review it and choose Save to keep it.';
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

  function undoGeneration(draft: NonNullable<typeof previousDraft>) {
    skillMd = draft.skillMd;
    others = draft.others;
    opened = draft.opened;
    note = draft.note;
    previousDraft = undefined;
    generationStatus = 'Restored the draft from before the latest AI replacement.';
    generationError = '';
    generationFields = [];
  }
</script>

<form class="editor" use:studioSave onsubmit={(event) => {
  event.preventDefault();
  onsave(draft, note);
}}>
  {#if allowGeneration}
  <section class="generation" aria-label="Generate a skill with AI">
    <div class="gen-head">
      <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2l1.4 3.6L13 7l-3.6 1.4L8 12l-1.4-3.6L3 7l3.6-1.4z" /></svg>
      <h4>Generate with AI</h4>
    </div>
    <label for={`${id}-description`}>Describe the skill you want Copilot to create</label>
    <textarea id={`${id}-description`} class="prompt-area" bind:value={description} rows="3" maxlength="8000" disabled={saving}></textarea>
    <p class="muted">Copilot returns a validated proposal. Nothing is saved until you choose Save.</p>
    <div class="controls">
      <button type="button" class="primary" disabled={saving || generating || !description.trim()} onclick={() => void generate()}>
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
    {#if generating}<p role="status" aria-live="polite">{generationStatus}</p>{:else if generationStatus}<p role="status">{generationStatus}</p>{/if}
    {#if generationError}
      <div role="alert">
        <p>{generationError}</p>
        {#if generationFields.length}<ul>{#each generationFields as message, index (index)}<li>{message}</li>{/each}</ul>{/if}
      </div>
    {/if}
  </section>
  {/if}
  <div class="controls">
    <label for={`${id}-skill-md`}>SKILL.md</label>
    {#if dirty}<span class="muted dirty">Unsaved changes</span>{/if}
  </div>
  <textarea id={`${id}-skill-md`} bind:value={skillMd} rows="16" spellcheck="false"></textarea>
  <FrontmatterNotice {problems} {saving} fields={[
    { id: `${id}-skill-md`, label: 'SKILL.md', text: skillMd, update: (value) => skillMd = value },
  ]} />
  <div>
    <button type="button" aria-pressed={previewing} onclick={() => (previewing = !previewing)}>Preview</button>
  </div>
  {#if previewing}
    <section class="preview" aria-label="Preview">{@html safeMarkdown(skillMd.replace(frontmatter, ''))}</section>
  {/if}
  <h4>Other files</h4>
  <ul class="files">
    {#each others as file (file.path)}
      <li>
        <span>{file.path}</span>
        <button type="button" aria-label={`Remove ${file.path}`} onclick={() => (others = others.filter((other) => other.path !== file.path))}>Remove</button>
      </li>
      {#if 'text' in file}
        <li><textarea class="companion" aria-label={`Edit ${file.path}`} value={asLf(file.text)} spellcheck="false"
          disabled={saving} oninput={(event) => {
            const text = skillMdText(opened, file.path, event.currentTarget.value);
            others = others.map((entry) => entry.path === file.path ? { path: file.path, text } : entry);
          }}></textarea></li>
      {/if}
    {:else}
      <li class="muted">No other files.</li>
    {/each}
  </ul>
  <div>
    <label class="control-link upload">Add files…<input type="file" multiple disabled={saving} onchange={(event) => void add(event.currentTarget)} /></label>
  </div>
  <label for={`${id}-note`}>Note</label>
  <input id={`${id}-note`} bind:value={note} maxlength="500" autocomplete="off" />
  <div class="controls">
    <button class="primary" type="submit" data-save={dirty && !problems.length && !generating ? '' : undefined} disabled={saving}>{submitLabel}</button>
    <button type="button" onclick={oncancel}>Cancel</button>
  </div>
</form>

<style>
  .editor { display: grid; gap: var(--space-3); }
  .generation {
    display: grid;
    gap: var(--space-2);
    padding: var(--space-4);
    border: 1px solid color-mix(in srgb, var(--action) 30%, var(--line));
    border-radius: var(--radius);
    background: var(--canvas);
  }
  .gen-head { display: flex; align-items: center; gap: var(--space-2); color: var(--action-hover); }
  .gen-head svg { inline-size: 16px; block-size: 16px; flex: none; }
  .gen-head h4 { margin: 0; font-size: var(--text-section); color: var(--action-hover); }
  .generation p { margin: 0; }
  label { color: var(--muted); font-weight: 600; }
  textarea {
    inline-size: 100%;
    min-block-size: 16rem;
    padding: .55rem .65rem;
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    font: var(--text-body)/1.5 var(--mono);
    resize: vertical;
  }
  .prompt-area { min-block-size: 5.5rem; font: var(--text-body)/1.5 var(--font-ui); }
  .companion { min-block-size: 7rem; }
  textarea:focus-visible { outline: 2px solid var(--link); outline-offset: 3px; }
  .preview { padding: .65rem .9rem; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); overflow-wrap: anywhere; }
  h4 { margin: .5rem 0 0; font-size: var(--text-roomy); }
  .files { margin: 0; padding: 0; list-style: none; }
  .files li { display: flex; align-items: center; justify-content: space-between; gap: .5rem; padding-block: .3rem; border-top: 1px solid var(--line); font-family: var(--mono); overflow-wrap: anywhere; }
  .upload { position: relative; cursor: pointer; color: var(--ink); }
  .upload:focus-within { outline: 2px solid var(--link); outline-offset: 3px; }
  .upload input { position: absolute; inline-size: 1px; block-size: 1px; opacity: 0; pointer-events: none; }
  .controls { display: flex; flex-wrap: wrap; gap: .5rem; }
</style>
