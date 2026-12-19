import { onDestroy } from 'svelte';
import { useShell } from '../../shell/context.js';

/** A fresh snapshot invalidates even an edit followed by a return to the same filters. */
export function createFilterReset<T>(view: () => string, read: () => T, apply: (value: T) => void, empty: T) {
  const shell = useShell();
  const snapshot = $derived({ filters: read(), view: view(), scope: shell.scope, owner: shell.drafts, access: shell.accessVersion });
  let retired = false;
  onDestroy(() => { retired = true; });
  return () => {
    const previous = snapshot.filters;
    apply(empty);
    const cleared = snapshot;
    shell.pushToast?.({
      message: 'Filters cleared.',
      action: { label: 'Undo', onAction: () => { if (!retired && snapshot === cleared) apply(previous); } },
    });
  };
}

export function hiddenMatch(query: string, visible: string[], fields: Record<string, string | undefined>) {
  const term = query.trim().toLowerCase();
  if (!term || visible.some((text) => text.toLowerCase().includes(term))) return;
  for (const [label, text] of Object.entries(fields)) {
    if (!text) continue;
    const index = text.toLowerCase().indexOf(term);
    if (index < 0) continue;
    const start = Math.max(index - 18, 0);
    const end = index + term.length + 18;
    return { label, text: `${start ? '…' : ''}${text.slice(start, end)}${end < text.length ? '…' : ''}` };
  }
  return undefined;
}
