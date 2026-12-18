<script lang="ts">
  import type { ToastQueue } from './toasts.svelte.js';

  let { toasts }: { toasts: ToastQueue } = $props();

  function leavePointer(id: number, event: MouseEvent) {
    const toast = event.currentTarget as HTMLElement;
    if (!toast.contains(document.activeElement)) toasts.resume(id);
  }

  function leaveFocus(id: number, event: FocusEvent) {
    const toast = event.currentTarget as HTMLElement;
    if (event.relatedTarget instanceof Node && toast.contains(event.relatedTarget)) return;
    if (!toast.matches(':hover')) toasts.resume(id);
  }
</script>

<section class="toast-region" aria-label="Notifications" aria-live="polite" aria-relevant="additions">
  {#each toasts.entries as toast (toast.id)}
    <div class="toast" data-toast data-tone={toast.tone} role={toast.tone === 'error' ? 'alert' : 'status'} aria-atomic="true"
      onmouseenter={() => toasts.pause(toast.id)} onmouseleave={(event) => leavePointer(toast.id, event)}
      onfocusin={() => toasts.pause(toast.id)} onfocusout={(event) => leaveFocus(toast.id, event)}>
      <div class="body">
      {#if toast.activate}
        <button class="toast-activate" type="button" onclick={() => toasts.runActivation(toast.id)}>{toast.message}</button>
      {:else}
        <p>{toast.message}</p>
      {/if}
      {#if toast.repeatCount > 1}<strong data-numeric>×{toast.repeatCount}</strong>{/if}
      {#if toast.action}
        <button class="quiet-action" type="button" onclick={() => toasts.runActivation(toast.id)}>{toast.action.label}</button>
      {/if}
      </div>
      <button class="toast-dismiss" type="button" aria-label={`Dismiss notification: ${toast.message}`}
        onclick={() => toasts.dismiss(toast.id)}>×</button>
      {#key toast.repeatCount}
        <span class="progress" aria-hidden="true" style:animation-duration={`${toast.durationMs}ms`}
          style:animation-play-state={toast.paused ? 'paused' : 'running'}></span>
      {/key}
    </div>
  {/each}
</section>

<style>
  .toast-region {
    position: fixed;
    z-index: 5;
    inset-inline-end: var(--space-5);
    inset-block-end: var(--space-5);
    display: grid;
    gap: var(--space-2);
    inline-size: min(360px, calc(100vw - 2 * var(--space-5)));
    pointer-events: none;
    max-block-size: 60dvh;
    overflow-y: auto;
    grid-auto-rows: max-content;
  }
  .toast {
    position: relative;
    display: grid;
    grid-template-columns: minmax(0, 1fr) auto;
    align-items: stretch;
    overflow: hidden;
    border: 1px solid color-mix(in srgb, var(--green-mark) 55%, var(--line));
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--green-ink);
    box-shadow: 0 5px 18px color-mix(in srgb, var(--ink) 20%, transparent);
    animation: sf-reveal var(--motion);
    pointer-events: auto;
  }
  .toast[data-tone='error'] { color: var(--red-ink); border-color: var(--red-mark); }
  .toast[data-tone='info'] { color: var(--blue-ink); border-color: var(--blue-mark); }
  .toast[data-tone='action'] { color: var(--ink); border-color: var(--stroke); }
  .body { display: flex; align-items: center; gap: var(--space-2); padding-inline-end: var(--space-2); }
  .body p, .toast-activate { flex: 1; min-inline-size: 0; }
  .progress { position: absolute; bottom: 0; left: 0; width: 100%; height: 2px; background: currentColor; transform-origin: left; animation: countdown linear forwards; }
  @keyframes countdown { to { transform: scaleX(0); } }
  p, .toast-activate {
    margin: 0;
    padding: .7rem var(--space-4);
    overflow-wrap: anywhere;
  }
  .toast-activate {
    min-inline-size: 0;
    border: 0;
    border-radius: 0;
    background: transparent;
    color: inherit;
    text-align: start;
  }
  .toast-activate:hover { background: var(--green-fill); }
  .toast-activate:focus-visible, .toast-dismiss:focus-visible {
    outline: 2px solid var(--link);
    outline-offset: -3px;
  }
  .toast-dismiss {
    min-inline-size: var(--control);
    min-block-size: var(--control);
    padding: 0 var(--space-3);
    border: 0;
    border-inline-start: 1px solid var(--line);
    border-radius: 0;
    background: var(--quiet);
    color: var(--muted);
    font-size: var(--text-title);
  }
  .toast-dismiss:hover { background: var(--selection); color: var(--ink); }
  @media (prefers-reduced-motion: reduce) { .toast { animation: none; } .progress { display: none; } }
</style>
