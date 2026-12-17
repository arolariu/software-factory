<script lang="ts">
  import { DEFAULT_CHOICE_PICKER_MAX } from './constants.js';

  interface Props {
    label: string;
    options: readonly string[];
    value: string[];
    disabled?: boolean;
    max?: number;
  }
  let { label, options, value = $bindable(), disabled = false, max = DEFAULT_CHOICE_PICKER_MAX }: Props = $props();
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
      {`${option}${options.includes(option) ? '' : ' (unavailable)'}`}
    </label>
  {/each}
</fieldset>

<style>
  fieldset { display: flex; flex-wrap: wrap; gap: var(--space-2); border: 0; padding: 0; margin: 0; }
  legend { color: var(--muted); font-size: var(--text-label); font-weight: 600; }
  label { display: inline-flex; gap: var(--space-1); align-items: center; }
</style>
