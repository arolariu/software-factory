<script lang="ts">
  import { submitKey } from '../../../shell/ui/keys.js';
  import MarkdownPreview from '../../../shell/ui/MarkdownPreview.svelte';
  import { applyMarkdownKeydown, applyMarkdownUrlPaste } from '../markdown-shortcuts.js';
  import { COMPOSER_BODY_MAX_LENGTH, COMPOSER_DRAFT_BODY_MAX_LENGTH } from '../constants.js';
  import { draftParts } from '../edit-values.js';
  import CharacterCount from './CharacterCount.svelte';

  let { id, label, value = $bindable(), input = $bindable(), preview = $bindable(false), disabled,
    images, describedBy, onSubmit, onFiles }: {
    id: string; label: string; value: string; disabled: boolean; input?: HTMLTextAreaElement | undefined; preview?: boolean;
    images?: ReadonlyMap<string, string>; describedBy?: string; onSubmit: () => void; onFiles?: (files: FileList) => void;
  } = $props();
  let width = $state(0);
  let split = $state(false);
  let composing = false;
  const sideBySide = $derived(!preview && width >= 720 && split);
  const update = (next: string) => { value = next; };
</script>

<div class="editor" bind:clientWidth={width}>
  <div class="toolbar">
    <label for={id}>{label}</label>
    <CharacterCount {value} limit={COMPOSER_BODY_MAX_LENGTH} />
    {#if value.length >= .75 * COMPOSER_DRAFT_BODY_MAX_LENGTH}
      {@const parts = draftParts(value)}
      <span class="muted" data-numeric>AI context: {parts.included.length} included · {parts.omitted.length} omitted from the end</span>
    {/if}
    <div role="group" aria-label="Description view">
      <button type="button" {disabled} aria-pressed={!preview && !sideBySide} onclick={() => { preview = split = false; }}>Write</button>
      <button type="button" {disabled} aria-pressed={preview} onclick={() => { preview = true; split = false; }}>Preview</button>
      {#if width >= 720}
        <button type="button" {disabled} aria-pressed={sideBySide} onclick={() => { split = true; preview = false; }}>Split</button>
      {/if}
    </div>
  </div>
  <div class:split={sideBySide}>
    {#if !preview}
      <textarea {id} rows="8" bind:this={input} bind:value {disabled} aria-describedby={describedBy}
        maxlength={COMPOSER_BODY_MAX_LENGTH} placeholder="Summary, context, requirements, and acceptance criteria…"
        onkeydown={(event) => {
          if (!applyMarkdownKeydown(event, event.currentTarget, update)) submitKey(event, onSubmit);
        }}
        oncompositionstart={() => { composing = true; }} oncompositionend={() => { composing = false; }}
        onpaste={(event) => {
          if (composing || disabled) return;
          const files = event.clipboardData?.files;
          if (onFiles && files?.length) { event.preventDefault(); onFiles(files); }
          else applyMarkdownUrlPaste(event, event.currentTarget, update);
        }}
        ondragover={(event) => { if (onFiles && event.dataTransfer?.types.includes('Files')) event.preventDefault(); }}
        ondrop={(event) => {
          if (!onFiles || !event.dataTransfer?.types.includes('Files')) return;
          event.preventDefault();
          const files = event.dataTransfer.files;
          if (!composing && !disabled && files.length) onFiles(files);
        }}></textarea>
    {/if}
    {#if preview || sideBySide}
      <div class="composer-preview" inert={disabled}>
        {#if value.trim()}<MarkdownPreview markdown={value} {...(images && { images })} />
        {:else}<p class="muted">Nothing to preview yet. Write Markdown or use Generate with AI.</p>{/if}
      </div>
    {/if}
  </div>
</div>

<style>
  .editor { min-inline-size: 0; }
  .toolbar { display: flex; align-items: center; flex-wrap: wrap; gap: var(--space-2); margin-bottom: var(--space-1); }
  [role=group] { display: flex; gap: var(--space-1); margin-inline-start: auto; }
  button { font-size: var(--text-label); }
  button[aria-pressed=true] { color: var(--action-hover); background: var(--selection); border-color: var(--action); }
  .split { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: var(--space-3); }
  textarea, .composer-preview { inline-size: 100%; font: var(--text-body)/1.5 var(--font-ui); color: var(--ink); }
  .composer-preview { min-block-size: 140px; padding: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius); background: var(--canvas); }
  .split .composer-preview { max-block-size: 52vh; overflow: auto; }
</style>
