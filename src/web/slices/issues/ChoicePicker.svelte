<script lang="ts">
  import { ISSUE_LABEL_MAX_LENGTH } from '../../../shared/slices/issues/constants.js';
  import { DEFAULT_CHOICE_PICKER_MAX } from './constants.js';

  interface Props {
    label: string;
    options: readonly string[];
    displayName?: (option: string) => string;
    value: string[];
    disabled?: boolean;
    max?: number;
    allowNew?: boolean;
  }
  let { label, options, value = $bindable(), disabled = false, max = DEFAULT_CHOICE_PICKER_MAX,
    allowNew = false, displayName = (id) => id }: Props = $props();
  let pending = $state('');
  const candidate = $derived(pending.trim());
  const canAdd = $derived(candidate.length > 0 && value.length < max && !value.includes(candidate));

  function addLabel() {
    if (!canAdd) return;
    value = [...value, candidate];
    pending = '';
  }
  let search = $state('');
  let picker: HTMLFieldSetElement;
  const choices = $derived([...new Set([...value, ...options])].filter((item) =>
    value.includes(item) || displayName(item).toLowerCase().includes(search.trim().toLowerCase())));

  function keys(event: KeyboardEvent) {
    if (disabled || event.isComposing || event.ctrlKey || event.altKey || event.metaKey || !(event.target instanceof HTMLInputElement)) return;
    const field = event.target;
    if (field.type === 'search' && !search && event.key === 'Backspace' && value.length) {
      event.preventDefault();
      if (!event.repeat) value = value.slice(0, -1);
      return;
    }
    if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
    event.preventDefault();
    const available = [...picker.querySelectorAll<HTMLInputElement>('input[type=checkbox]:enabled')];
    if (event.key === 'Enter') {
      if (field.type === 'checkbox') field.click();
      else available.find((item) => !item.checked)?.click();
    } else {
      const index = available.indexOf(field);
      const direction = event.key === 'ArrowDown' ? 1 : -1;
      const next = index === -1 ? (direction > 0 ? 0 : available.length - 1) : index + direction;
      (available[next] ?? picker.querySelector('input'))?.focus();
    }
  }
</script>

<fieldset {disabled} bind:this={picker}>
  <legend>{label}</legend>
  {#if options.length}
    <input type="search" aria-label={`Filter ${label}`} placeholder="Filter choices" bind:value={search} onkeydown={keys} />
  {/if}
  {#each choices as option (option)}
    <label class:selected={value.includes(option)}>
      <input type="checkbox" checked={value.includes(option)}
        onkeydown={keys}
        disabled={!value.includes(option) && (value.length >= max || !options.includes(option))}
        onchange={(event) => {
          value = event.currentTarget.checked ? [...value, option] : value.filter((item) => item !== option);
        }} />
      {`${displayName(option)}${allowNew || options.includes(option) ? '' : ' (unavailable)'}`}
    </label>
  {/each}
  {#if search && choices.length === value.length}<span class="muted">No other matches.</span>{/if}
  {#if allowNew}
    <div class="new-label">
      <label>New label
        <input type="text" bind:value={pending} maxlength={ISSUE_LABEL_MAX_LENGTH} size="16"
          onkeydown={(event) => {
            if (event.key === 'Enter' && !event.isComposing) {
              event.preventDefault();
              addLabel();
            }
          }} />
      </label>
      <button type="button" disabled={!canAdd} onclick={addLabel}>Add label</button>
    </div>
  {/if}
</fieldset>

<style>
  fieldset { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); border: 0; padding: 0; margin: 0; min-inline-size: 0; }
  .selected { background: var(--selection); border-radius: var(--radius); color: var(--action-hover); }
  input[type=search] { width: 16ch; }
  legend { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  label { display: inline-flex; gap: var(--space-1); align-items: center; }
  .new-label { display: flex; flex-wrap: wrap; gap: var(--space-2); flex-basis: 100%; }
  .new-label label { flex-wrap: wrap; }
</style>
