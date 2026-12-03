<script lang="ts">
  import { shortcuts, type ShortcutMode } from './preferences.svelte.js';

  const options: readonly { value: ShortcutMode; label: string }[] = [
    { value: 'on', label: 'On: press /, R, G and ? on their own' },
    { value: 'modifier', label: 'Require Alt: hold Alt with each of them' },
    { value: 'off', label: 'Off: only Ctrl K, and the keys inside lists, work' },
  ];
</script>

<fieldset>
  <legend>Keyboard shortcuts</legend>
  <p class="muted">Single-key shortcuts help keyboard users, but speech input can trigger them by accident.</p>
  {#each options as option (option.value)}
    <label>
      <input type="radio" name="shortcut-mode" value={option.value}
        checked={shortcuts.mode === option.value}
        onchange={() => shortcuts.set(option.value)} />
      <span>{option.label}</span>
    </label>
  {/each}
</fieldset>

<style>
  fieldset { display: grid; gap: var(--space-2); margin: 0; padding: 0; border: 0; }
  legend { margin-block-end: var(--space-1); padding: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; }
  p { margin: 0 0 var(--space-2); max-inline-size: 68ch; }
  label { display: flex; align-items: center; gap: var(--space-3); min-block-size: var(--target); color: var(--ink); font-weight: 400; cursor: pointer; }
  input[type='radio'] { flex: none; inline-size: 16px; block-size: 16px; min-height: auto; margin: 0; padding: 0; }
</style>
