<script lang="ts">
  import { onDestroy, type Snippet } from 'svelte';

  let { open = $bindable(false), title, subtitle, width = '480px', height, busy = false, closeLabel = 'Close',
    describedBy, onClose, headerActions, footer, children }: {
    open?: boolean; title: string | Snippet; subtitle?: string; width?: string; height?: string | undefined; busy?: boolean;
    describedBy?: string;
    closeLabel?: string | null; onClose?: () => void; headerActions?: Snippet; footer?: Snippet; children: Snippet;
  } = $props();
  const uid = $props.id();
  let dialog: HTMLDialogElement;
  let previous: Element | null = null;
  function close() {
    if (busy) return;
    if (onClose) onClose();
    else open = false;
  }
  function restore() {
    if (!dialog?.open) return;
    dialog.close();
    if (previous?.isConnected && (previous instanceof HTMLElement || previous instanceof SVGElement)) previous.focus();
    previous = null;
  }
  $effect(() => {
    if (open && !dialog.open) {
      previous = document.activeElement;
      dialog.showModal();
    } else if (!open) restore();
  });
  onDestroy(restore);
</script>

<dialog bind:this={dialog} aria-labelledby={uid} aria-describedby={describedBy} style:inline-size={width} aria-busy={busy}
  oncancel={(event) => { event.preventDefault(); close(); }}
  onclick={(event) => { if (event.target === dialog) close(); }}>
  <div class="frame" style:block-size={height}>
    <header>
      <div>
        <h2 id={uid}>{#if typeof title === 'string'}{title}{:else}{@render title()}{/if}</h2>
        {#if subtitle}<p class="muted">{subtitle}</p>{/if}
      </div>
      {@render headerActions?.()}
      {#if closeLabel}<button type="button" disabled={busy} onclick={close}>{closeLabel}</button>{/if}
    </header>
    <div class="body">{@render children()}</div>
    {#if footer}<footer>{@render footer()}</footer>{/if}
  </div>
</dialog>

<style>
  dialog { max-inline-size: calc(100vw - 24px); max-block-size: 94dvh; padding: 0; color: var(--ink); background: var(--surface); border: 1px solid var(--line); border-radius: var(--radius); box-shadow: 0 12px 32px color-mix(in srgb, var(--ink) 20%, transparent); }
  dialog::backdrop { background: color-mix(in srgb, var(--ink) 22%, transparent); }
  .frame { display: flex; flex-direction: column; max-block-size: calc(94dvh - 2px); overflow-wrap: anywhere; }
  .body { flex: auto; min-block-size: 0; overflow: auto; overscroll-behavior: contain; }
  header, footer { display: flex; gap: var(--space-3); align-items: center; flex-wrap: wrap; padding: var(--space-4) var(--space-5); }
  header { justify-content: space-between; border-bottom: 1px solid var(--line); }
  header > div { flex: 1 1 16ch; }
  h2 { margin: 0; font-size: var(--text-section); }
  p { margin: var(--space-1) 0 0; }
  footer { justify-content: end; border-top: 1px solid var(--line); }
</style>
