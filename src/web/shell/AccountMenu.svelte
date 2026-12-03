<script lang="ts">
  import type { ApiDto } from '../../shared/api/schemas.js';

  const { me, copilot, onSignOut }: {
    me: ApiDto<'me'> | null;
    copilot: ApiDto<'copilotAccounts'> | null;
    onSignOut: () => void;
  } = $props();

  const uid = $props.id();
  let open = $state(false);
  let root = $state<HTMLDivElement>();
  let trigger = $state<HTMLButtonElement>();
  let panel = $state<HTMLDivElement>();

  function initials(name: string): string {
    const words = name.trim().split(/\s+/).filter(Boolean);
    if (words.length >= 2) return `${words[0]![0]}${words[1]![0]}`.toUpperCase();
    return (words[0] ?? '?').slice(0, 2).toUpperCase();
  }

  const copilotLine = $derived.by(() => {
    if (copilot === null) return null;
    const account = copilot.items.find((item) => item.id === copilot.defaultAccountId) ?? copilot.items[0];
    return account ? `Copilot: ${account.accountLabel}` : 'Copilot: not linked';
  });

  $effect(() => {
    if (open) panel?.querySelector<HTMLElement>('a')?.focus();
  });

  function close(focusTrigger = true) {
    open = false;
    if (focusTrigger) trigger?.focus();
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
    <button class="avatar" type="button" bind:this={trigger}
      aria-label={`Account: ${me.user.displayName}`}
      aria-expanded={open}
      aria-controls={`${uid}-account`}
      onclick={() => { open = !open; }}>{initials(me.user.displayName)}</button>
    <div class="panel" id={`${uid}-account`} hidden={!open} bind:this={panel}>
      <p class="signed-in">{`Signed in as ${me.user.displayName}`}</p>
      {#if copilotLine}<p class="copilot muted">{copilotLine}</p>{/if}
      <div class="actions">
        <a class="item" href="/settings" onclick={() => { open = false; }}>Settings</a>
        <button class="item" type="button" onclick={() => { open = false; onSignOut(); }}>Sign out</button>
      </div>
    </div>
  </div>
{:else}
  <a class="control-link sign-in" href="/settings">Sign in</a>
{/if}

<style>
  .account { flex: none; }
  .avatar {
    display: inline-grid;
    place-items: center;
    inline-size: var(--control);
    block-size: var(--control);
    padding: 0;
    border-radius: 50%;
    background: var(--surface);
    color: var(--ink);
    font-size: var(--text-label);
    font-weight: 700;
  }
  .panel {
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
    .panel { inset-inline: auto 0; inline-size: 240px; }
  }
  @media (prefers-reduced-motion: reduce) { .item { transition: none; } }
</style>
