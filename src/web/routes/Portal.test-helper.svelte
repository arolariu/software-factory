<script lang="ts">
  import { tick, untrack, type Component } from 'svelte';
  import AppShell from '../shell/AppShell.svelte';
  import { startSessionReads } from '../shell/session.js';
  import { testRouter } from '../shell/routing/navigation.test-helper.js';
  import type { PortalRouter } from '../shell/routing/navigation.svelte.js';
  import { portalPath, type Route } from '../shell/routing/routes.js';

  type Params = { runId: string | null; brainstormId: string | undefined };
  const { depends = () => {}, router = testRouter().router }: {
    depends?: (key: string) => void; router?: PortalRouter;
  } = $props();
  type LoadEvent = { params: Params; url: URL; depends(key: string): void; parent(): Promise<{ session: typeof session }> };
  const pages = import.meta.glob<Component<{ params: Params; data: object }>>(
    './**/+page.svelte', { eager: true, import: 'default' },
  );
  const loads = import.meta.glob<(event: LoadEvent) => object>('./**/+page.ts', { eager: true, import: 'load' });
  let session = $state.raw(startSessionReads());
  let revision = $state(0);
  const route = $derived(router.route);

  function pagePath(current: Route) {
    if (current.page === 'not-found') return '/[...missing=portal]';
    if (current.page === 'run-detail') return '/runs/[runId=opaque]';
    if (current.page === 'brainstorm-detail') return '/issues/brainstorming/[brainstormId=opaque]';
    return portalPath(router.url.pathname);
  }
  const path = $derived(pagePath(route));
  const View = $derived(pages[`.${path}/+page.svelte`]);
  const runId = $derived(route.runId);
  const brainstormId = $derived(route.brainstormId);
  const params = $derived({ runId, brainstormId });
  const data = $derived.by(() => {
    void revision;
    const load = loads[`.${path}/+page.ts`];
    const values = params;
    const url = untrack(() => router.url);
    return load?.({ params: values, url, depends, parent: async () => ({ session }) }) ?? {};
  });
  async function invalidate(key: string) {
    if (key === 'factory:session') session = startSessionReads();
    else revision++;
    await tick();
  }
</script>

<AppShell {router} {session} {invalidate}>
  {#if View}<View {params} {data} />{/if}
</AppShell>
