import type { Context } from '@opentelemetry/api';
import { onDestroy } from 'svelte';
import type { AgentPage } from '../../../shared/slices/agents/schemas.js';
import type { McpServerPage } from '../../../shared/slices/mcp-servers/schemas.js';
import type { PluginPage } from '../../../shared/slices/plugins/schemas.js';
import type { SkillPage } from '../../../shared/slices/skills/schemas.js';
import { useShell } from '../context.js';
import { bindRouteRead, createReadController } from './route-read.svelte.js';

export type RegisterId = 'agents' | 'skills' | 'plugins' | 'mcp-servers';
export type RegisterPage = AgentPage | McpServerPage | PluginPage | SkillPage;
export type RegisterRead<T> = (
  archived: boolean, cursor: string | undefined, signal: AbortSignal, context?: Context,
) => Promise<T>;

export function bindRegister<T extends RegisterPage>(
  id: RegisterId,
  source: () => RegisterRead<T>,
  archived: () => boolean,
  apply: (page: T, append: boolean, context?: Context) => void | Promise<void>,
  failed: (error: unknown) => void,
) {
  const shell = useShell();
  type Refresh = { context: Context | undefined; failure?: { error: unknown } };
  let refresh: Refresh | undefined;
  let loaded = $state(false);
  const first = bindRouteRead<T>(`factory:${id}`, () => {
    const read = source();
    return (signal) => read(archived(), undefined, signal, refresh?.context);
  }, async (result) => {
    if (!archived()) shell.reportCatalog?.(id, result);
    const action = refresh;
    loaded = result.ok;
    try {
      if (!result.ok) throw result.error;
      await apply(result.value, false, action?.context);
    } catch (error) {
      // A failed reload inside a command belongs to that command's error handler.
      if (action) action.failure = { error };
      else failed(error);
    }
  });
  const more = createReadController<T>((result) => {
    if (!result.ok) return failed(result.error);
    return apply(result.value, true);
  });
  onDestroy(more.dispose);

  return {
    signal: first.signal,
    get loaded() { return loaded; },
    get pending() { return first.pending || more.pending; },
    get paging() { return more.pending; },
    async load(cursor?: string, context?: Context) {
      if (cursor) return more.start((signal) => source()(archived(), cursor, signal, context));
      more.cancel();
      loaded = false;
      const action: Refresh = { context };
      refresh = action;
      try {
        await first.refresh();
        if (action.failure) throw action.failure.error;
      } finally {
        if (refresh === action) refresh = undefined;
      }
    },
  };
}
