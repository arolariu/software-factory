<script lang="ts">
  import { ISSUE_LABEL_MAX_LENGTH } from '../../../shared/slices/issues/constants.js';
  import { DEFAULT_CHOICE_PICKER_MAX } from './constants.js';

  interface Props {
    label: string;
    options: readonly string[];
    value: string[];
    disabled?: boolean;
    max?: number;
    allowNew?: boolean;
  }
  let { label, options, value = $bindable(), disabled = false, max = DEFAULT_CHOICE_PICKER_MAX, allowNew = false }: Props = $props();
  let pending = $state('');
  const candidate = $derived(pending.trim());
  const canAdd = $derived(candidate.length > 0 && value.length < max && !value.includes(candidate));

  function addLabel() {
    if (!canAdd) return;
    value = [...value, candidate];
    pending = '';
  }
</script>

<fieldset {disabled}>
  <legend>{label}</legend>
  {#each [...new Set([...value, ...options])] as option (option)}
    <label>
      <input type="checkbox" checked={value.includes(option)}
        disabled={!value.includes(option) && (value.length >= max || !options.includes(option))}
        onchange={(event) => {
          value = event.currentTarget.checked ? [...value, option] : value.filter((item) => item !== option);
        }} />
      {`${option}${allowNew || options.includes(option) ? '' : ' (unavailable)'}`}
    </label>
  {/each}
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
  fieldset { display: flex; flex-wrap: wrap; gap: var(--space-2); border: 0; padding: 0; margin: 0; }
  legend { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  label { display: inline-flex; gap: var(--space-1); align-items: center; }
  .new-label { display: flex; flex-wrap: wrap; gap: var(--space-2); flex-basis: 100%; }
  .new-label label { flex-wrap: wrap; }
</style>
