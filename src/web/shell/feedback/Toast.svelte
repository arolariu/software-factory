<script lang="ts">
  import type { ActiveToast } from './toast.js';

  const { toast, ondismiss }: { toast: ActiveToast; ondismiss: (id: number) => void } = $props();
</script>

<div class="toast" class:error={toast.kind === 'error'} role={toast.kind === 'success' ? 'status' : 'alert'}>
  <div>
    <strong>{toast.kind === 'success' ? 'Success' : 'Error'}</strong>
    <p>{toast.message}</p>
  </div>
  <button type="button" aria-label="Dismiss notification" onclick={() => ondismiss(toast.id)}>Dismiss</button>
</div>

<style>
  .toast {
    position: fixed;
    z-index: 4;
    inset-block-end: var(--space-5);
    inset-inline-start: var(--space-5);
    display: flex;
    align-items: start;
    justify-content: space-between;
    gap: var(--space-4);
    inline-size: min(24rem, calc(100vw - 2 * var(--space-5)));
    padding: .75rem .85rem;
    border: 1px solid color-mix(in srgb, var(--green-mark) 45%, var(--line));
    border-radius: var(--radius);
    background: var(--green-fill);
    color: var(--green-ink);
    box-shadow: 0 6px 24px color-mix(in srgb, var(--ink) 18%, transparent);
  }
  .toast.error {
    border-color: color-mix(in srgb, var(--red-mark) 45%, var(--line));
    background: var(--danger-surface);
    color: var(--danger);
  }
  .toast div { min-inline-size: 0; }
  strong { display: block; font-weight: 700; }
  p { margin: .15rem 0 0; overflow-wrap: anywhere; }
  button { flex: none; min-height: var(--target); padding: 0 .45rem; background: var(--surface); color: inherit; }
  @media (max-width: 480px) {
    .toast { inset-block-end: var(--space-3); inset-inline-start: var(--space-3); inline-size: calc(100vw - 2 * var(--space-3)); }
  }
</style>
