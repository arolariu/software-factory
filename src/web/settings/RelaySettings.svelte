<script lang="ts">
  import { onMount } from 'svelte';
  import type { Context } from '@opentelemetry/api';
  import type { ByocSettingsDto, RelayMode } from '../../shared/api/byoc-schemas.js';
  import { useShell } from '../shell/context.js';
  import { trackAction } from '../shell/telemetry/actions.js';
  import { RunnerApiError, updateByocSettings } from './runners-client.js';

  const { settings, onSaved, stale, component = 'RunnersPage' }: {
    settings: ByocSettingsDto;
    onSaved: (next: ByocSettingsDto, ctx: Context) => void | Promise<void>;
    stale: boolean;
    component?: 'RunnersPage' | 'Management';
  } = $props();
  const shell = useShell();
  const controller = new AbortController();
  const modes: { id: RelayMode; label: string }[] = [
    { id: 'none', label: 'Direct only (same host / LAN)' },
    { id: 'n0', label: 'n0 public relay (development)' },
    { id: 'url', label: 'Custom iroh-relay URL' },
  ];
  let relayMode = $state<RelayMode>('none');
  let relayUrl = $state('');
  let accountSessionLimit = $state<number>();
  let version = $state(0);
  let dirty = $state(false);
  let saving = $state(false);
  let error = $state('');

  function reset(next: ByocSettingsDto) {
    version = next.version;
    relayMode = next.relayMode;
    relayUrl = next.relayUrl ?? '';
    accountSessionLimit = next.accountSessionLimit;
    dirty = false;
    error = '';
  }

  $effect(() => { if (!dirty && settings.version >= version) reset(settings); });
  onMount(() => {
    const release = shell.guardLeave?.(() => dirty);
    return () => { release?.(); controller.abort(); };
  });

  async function save(event: SubmitEvent) {
    event.preventDefault();
    if (saving || stale || accountSessionLimit === undefined) return;
    const input = { version, relayMode, relayUrl: relayMode === 'url' ? relayUrl.trim() : null, accountSessionLimit };
    saving = true;
    error = '';
    try {
      await trackAction('ui.action.settings.save_byoc', { 'ui.component': component }, async (ctx) => {
        const next = await updateByocSettings(input, controller.signal);
        if (controller.signal.aborted) return;
        reset(next);
        shell.showToast('BYOC settings saved.');
        await onSaved(next, ctx);
      });
    } catch (cause) {
      if (controller.signal.aborted) return;
      error = cause instanceof RunnerApiError
        ? cause.code === 'SETTINGS_CHANGED' ? 'Settings changed elsewhere. Reload and try again.' : cause.title
        : 'Could not save BYOC settings.';
    } finally { saving = false; }
  }
</script>

<form aria-label="Relay settings" onsubmit={save}>
  <fieldset disabled={saving}>
    <legend>Relay mode</legend>
    {#each modes as mode}
      <label class="radio" class:selected={mode.id === relayMode}>
        <input type="radio" name="relayMode" value={mode.id} checked={relayMode === mode.id}
          onchange={() => { relayMode = mode.id; dirty = true; }} />{mode.label}
      </label>
    {/each}
  </fieldset>
  {#if relayMode === 'none'}
    <p class="precondition" role="status">
      Direct-only mode binds the gateway to loopback (<code>127.0.0.1</code>) for same-machine runners.
      Switch to <strong>n0 public relay</strong> (development) or a <strong>Custom iroh-relay URL</strong> (self-hosted <code>iroh-relay</code>) before pairing a remote machine.
    </p>
  {/if}
  <div class="fields">
    {#if relayMode === 'url'}
      <label>Custom relay URL
        <input type="url" required disabled={saving} placeholder="https://relay.example.com"
          bind:value={relayUrl} oninput={() => { dirty = true; }} />
      </label>
    {/if}
    <label>Account session limit
      <input type="number" min="1" max="64" step="1" required disabled={saving}
        bind:value={accountSessionLimit} oninput={() => { dirty = true; }} />
    </label>
    <button class="primary" type="submit" disabled={saving || stale}>Save</button>
    {#if dirty}<button type="button" disabled={saving} onclick={() => reset(settings)}>Revert relay changes</button>{/if}
  </div>
  {#if error}<p class="notice" role="alert">{error}</p>{/if}
</form>

<style>
  form { display: grid; min-inline-size: 0; gap: var(--space-3); }
  fieldset, .fields { display: flex; flex-wrap: wrap; gap: var(--space-2); min-inline-size: 0; padding: 0; border: 0; margin: 0; }
  legend { font-size: var(--text-section); font-weight: 700; margin-block-end: var(--space-2); }
  .radio { display: inline-flex; align-items: center; gap: var(--space-2); padding: 5px 8px; border: 1px solid var(--line); border-radius: var(--radius); cursor: pointer; font-size: var(--text-body); }
  .radio.selected { background: var(--selection); color: var(--action-hover); border-color: var(--action); }
  .radio input { min-height: 0; margin: 0; accent-color: var(--action); }
  .fields { align-items: end; }
  .fields label { display: grid; gap: var(--space-1); min-inline-size: 0; color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  input { min-inline-size: 0; }
  .notice { margin: 0; }
  .precondition { margin: 0; padding: var(--space-2) var(--space-3); border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); color: var(--muted); font-size: var(--text-label); }
</style>
