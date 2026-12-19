<script lang="ts">
  import { onDestroy, tick } from 'svelte';
  import type { ReferenceKind } from './api.js';

  let { id, kind, lookup, value = $bindable(), disabled }: {
    id: string; kind: ReferenceKind; lookup: (kind: ReferenceKind) => Promise<string[]>;
    value: string; disabled: boolean;
  } = $props();
  let input: HTMLInputElement;
  let names = $state.raw<string[]>();
  let loading = $state(false), failed = $state(false), open = $state(false);
  let caret = $state(0), active = $state(-1);
  let retired = false;
  onDestroy(() => { retired = true; });

  const start = $derived(value.slice(0, caret).lastIndexOf(',') + 1);
  const comma = $derived(value.indexOf(',', caret));
  const token = $derived(value.slice(start, comma === -1 ? undefined : comma));
  const query = $derived(token.trim().toLowerCase());
  const selected = $derived(new Set(value.split(',').map((part) => part.trim()).filter(Boolean)));
  const choices = $derived((names ?? []).filter((name) => !selected.has(name) && name.toLowerCase().startsWith(query)));
  const unknown = $derived([...selected].filter((name) => names && !names.includes(name)));
  const expanded = $derived(open && !disabled && choices.length > 0);

  function locate() {
    caret = input.selectionStart ?? value.length;
    active = -1;
    open = true;
  }

  async function focus() {
    locate();
    if (loading || failed || names) return;
    loading = true;
    try {
      const result = await lookup(kind);
      if (!retired) names = result;
    } catch {
      if (!retired) failed = true;
    } finally {
      if (!retired) loading = false;
    }
  }

  async function accept(name: string) {
    const from = start + token.length - token.trimStart().length;
    const end = from + name.length;
    value = value.slice(0, from) + name + value.slice(from + token.trim().length);
    open = false;
    active = -1;
    await tick();
    if (retired) return;
    input.focus();
    input.setSelectionRange(end, end);
    caret = end;
  }

  function keys(event: KeyboardEvent) {
    if (event.isComposing || event.defaultPrevented || event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === 'Escape' && open) {
      if (expanded) event.preventDefault();
      open = false;
      active = -1;
    } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      const position = input.selectionStart ?? value.length;
      if (caret !== position) locate();
      if (!choices.length) return;
      event.preventDefault();
      open = true;
      active = event.key === 'ArrowDown' ? (active + 1) % choices.length : active <= 0 ? choices.length - 1 : active - 1;
      void tick().then(() => document.getElementById(`${id}-option-${active}`)?.scrollIntoView({ block: 'nearest' }));
    } else if (event.key === 'Enter' && expanded && choices[active]) {
      event.preventDefault();
      void accept(choices[active]!);
    }
  }
</script>

<input {id} type="text" role="combobox" bind:this={input} bind:value {disabled} autocomplete="off" spellcheck="false"
  placeholder={kind === 'skills' ? 'threat-model, vault-audit' : 'get_run_context, submit_review'}
  aria-autocomplete="list" aria-expanded={expanded} aria-controls={`${id}-names`} aria-describedby={`${id}-help`}
  aria-activedescendant={expanded && choices[active] ? `${id}-option-${active}` : undefined}
  onfocus={focus} onblur={() => open = false} oninput={locate} onclick={locate} onkeydown={keys}
  onkeyup={(event) => { if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) locate(); }} />
<div id={`${id}-names`} role="listbox" aria-label={`Known ${kind}`} hidden={!expanded}>
  {#if expanded}
    {#each choices as name, i (name)}
      <button type="button" tabindex="-1" role="option" aria-selected={active === i} id={`${id}-option-${i}`}
        onmousedown={(event) => event.preventDefault()} onclick={() => accept(name)}>{name}</button>
    {/each}
  {/if}
</div>
<div class="muted" id={`${id}-help`}>
  {#if failed}
    Suggestions unavailable. You can still enter names manually.
  {:else if loading}
    Loading suggestions…
  {:else}
    {kind === 'skills' ? 'Suggestions from the first page of skills.' : 'Suggestions from saved loadouts. Names do not grant access.'}
  {/if}
  {#if unknown.length}<div>Unverified: {unknown.join(', ')}</div>{/if}
</div>

<style>
  input { inline-size: 100%; min-inline-size: 0; font-family: var(--mono); }
  [role=listbox] { overflow: auto; max-block-size: 9rem; border: 1px solid var(--stroke); border-radius: var(--radius); }
  button { display: block; inline-size: 100%; text-align: start; border: 0; font-family: var(--mono); overflow-wrap: anywhere; }
  [aria-selected=true] { color: var(--action-hover); background: var(--selection); }
  .muted { font-size: var(--text-label); overflow-wrap: anywhere; }
</style>
