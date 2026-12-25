<script lang="ts">
  import type { CopilotAccountsDto, MeDto } from '../../../shared/slices/identity/schemas.js';
  import { trackAction } from '../telemetry/actions.js';
  import { pinPanel } from '../ui/tooltip.svelte.js';
  import { preferences } from '../ui/preferences.svelte.js';
  import ShortcutSetting from '../feedback/ShortcutSetting.svelte';
  import StatusChip from '../ui/StatusChip.svelte';

  const { me, copilot, onSignOut, deviceLabel, desktop = false }: {
    me: MeDto | null;
    copilot: CopilotAccountsDto | null;
    onSignOut: () => void;
    deviceLabel?: string;
    /** Whether the portal is in the desktop app. */
    desktop?: boolean;
  } = $props();

  const sections = $derived([
    ['connections', 'Connections'], ['agentic', 'Agentic Runs'], ['runtimes', 'Managed Runtimes'], ...(desktop ? [['desktop', 'Desktop']] : []),
  ]);

  const uid = $props.id();
  let open = $state(false);
  let brokenUrl = $state<string | null>(null);
  let root = $state<HTMLDivElement>();
  let trigger = $state<HTMLButtonElement>();
  let panel = $state<HTMLDivElement>();
  const avatarUrl = $derived(me?.user.avatarUrl && me.user.avatarUrl !== brokenUrl ? me.user.avatarUrl : null);

  function initials(name: string): string {
    const words = name.trim().split(/\s+/).filter(Boolean);
    if (words.length >= 2) return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
    return (words[0] ?? '?').slice(0, 2).toUpperCase();
  }

  const account = $derived(copilot?.items.find((item) => item.id === copilot.defaultAccountId) ?? copilot?.items[0]);

  $effect(() => {
    if (!open || !panel || !trigger) return;
    const release = pinPanel(panel, trigger);
    panel.querySelector<HTMLElement>('a')?.focus();
    return release;
  });

  function close() {
    open = false;
    trigger?.focus();
  }

  function onKeydown(event: KeyboardEvent) {
    if (open && event.key === 'Escape') {
      event.preventDefault();
      close();
    }
  }

  function clickOutside(event: MouseEvent) {
    if (open && root && !root.contains(event.target as Node)) close();
  }

  function focusOutside(event: FocusEvent) {
    const next = event.target as HTMLElement;
    if (open && root && next.tabIndex >= 0 && !root.contains(next)) open = false;
  }
</script>

<svelte:window onkeydown={onKeydown} />
<svelte:document onclick={clickOutside} onfocusin={focusOutside} />

{#if me}
  <div class="account" bind:this={root}>
    <button class="avatar" class:has-photo={avatarUrl !== null} type="button" bind:this={trigger}
      aria-label={`Account: ${me.user.displayName}`}
      aria-expanded={open}
      aria-controls={`${uid}-account`}
      onclick={() => { open = !open; }}>
      {#if avatarUrl}
        <img class="avatar-img" src={avatarUrl} alt="" referrerpolicy="no-referrer" onerror={() => { brokenUrl = avatarUrl; }} />
      {:else}
        {initials(me.user.displayName)}
      {/if}
    </button>
    <div class="panel" id={`${uid}-account`} hidden={!open} bind:this={panel}>
      <div class="profile-head">
        {#if avatarUrl}
          <img class="panel-avatar" src={avatarUrl} alt="" referrerpolicy="no-referrer" />
        {/if}
        <div>
          <p class="signed-in">{`Signed in as ${me.user.displayName}`}</p>
          {#if deviceLabel}<p class="muted">{deviceLabel}</p>{/if}
          {#if copilot}<p class="copilot muted">Copilot: {account?.accountLabel ?? 'not linked'}</p>{/if}
          {#if account}<StatusChip status={account.state === 'connected'
            ? { family: 'ready', label: 'Connected' } : { family: 'action', label: 'Reconnect Copilot' }} />{/if}
        </div>
      </div>
      <div class="actions">
        <a class="item" href="/settings" onclick={() => { open = false; }}>Settings</a>
        {#each sections as [hash, label]}
          <a class="item" href={`/settings#${hash}`} onclick={() => { open = false; }}>{label}</a>
        {/each}
        <label>List density
          <select value={preferences.listDensity} onchange={(event) => preferences.setListDensity(event.currentTarget.value === 'comfortable' ? 'comfortable' : 'compact')}>
            <option value="compact">Compact</option>
            <option value="comfortable">Comfortable</option>
          </select>
        </label>
        <ShortcutSetting compact />
        <button class="item" type="button" onclick={() => { open = false; onSignOut(); }}>Sign out</button>
      </div>
    </div>
  </div>
{:else}
  <a class="control-link sign-in" href="/settings" onclick={() => void trackAction('ui.action.auth.sign_in', { 'ui.component': 'AccountMenu' }, () => {})}>Sign in</a>
{/if}

<style>
  .account { flex: none; }
  .avatar {
    display: inline-grid;
    place-items: center;
    inline-size: var(--control);
    block-size: var(--control);
    padding: 0;
    overflow: hidden;
    border-radius: 50%;
    background: var(--surface);
    color: var(--ink);
    font-size: var(--text-label);
    font-weight: 700;
    transition: background-color var(--motion);
  }
  .avatar:hover { background: var(--selection); border-color: var(--action); }
  .avatar.has-photo { border-color: var(--action); }
  .avatar-img { inline-size: 100%; block-size: 100%; object-fit: cover; display: block; }
  .profile-head { display: flex; align-items: center; gap: var(--space-3); }
  .panel-avatar { inline-size: 32px; block-size: 32px; border-radius: 50%; object-fit: cover; flex: none; border: 1px solid var(--line); }
  label { display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; padding: var(--space-2); }
  .panel {
    --panel-width: 328px;
    max-block-size: 75dvh;
    overflow: auto;
    position: absolute;
    z-index: 3;
    inset-inline: var(--space-3);
    max-inline-size: 260px;
    margin-inline-start: auto;
    margin-block-start: var(--space-1);
    padding: var(--space-3);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    box-shadow: 0 8px 24px color-mix(in srgb, var(--ink) 16%, transparent);
  }
  .signed-in { margin: 0; font-weight: 600; color: var(--ink); overflow-wrap: anywhere; }
  .copilot { margin: var(--space-1) 0 0; font-size: var(--text-label); overflow-wrap: anywhere; }
  .actions { display: grid; gap: 2px; margin-block-start: var(--space-3); padding-block-start: var(--space-2); border-block-start: 1px solid var(--line); }
  .item {
    display: flex;
    align-items: center;
    inline-size: 100%;
    min-block-size: var(--control);
    padding: var(--space-1) var(--space-3);
    border: 0;
    border-radius: var(--radius);
    background: transparent;
    color: var(--ink);
    font-weight: 500;
    text-align: start;
    text-decoration: none;
    transition: background-color var(--motion);
  }
  .item:hover { background: var(--selection); }
  .sign-in { white-space: nowrap; }
  @media (min-width: 768px) {
    .account { position: relative; }
    .panel { inset-inline: auto 0; inline-size: var(--panel-width); }
  }
  @media (prefers-reduced-motion: reduce) { .item { transition: none; } }
</style>
