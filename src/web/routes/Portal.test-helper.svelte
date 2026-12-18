<script lang="ts">
  import type { Component } from 'svelte';
  import AppShell from '../shell/AppShell.svelte';
  import { startSessionReads } from '../shell/session.js';
  import { testRouter } from '../shell/routing/navigation.test-helper.js';
  import { portalPath, type Route } from '../shell/routing/routes.js';

  const pages = import.meta.glob<Component<{ params: Record<string, string | null> }>>(
    './**/+page.svelte', { eager: true, import: 'default' },
  );
  const { router } = testRouter();
  let session = $state.raw(startSessionReads());
  const route = $derived(router.route);

  function pagePath(current: Route) {
    if (current.page === 'not-found') return '/[...missing=portal]';
    if (current.page === 'run-detail') return '/runs/[runId=opaque]';
    if (current.page === 'workbench') return '/connections';
    return portalPath(router.url.pathname);
  }
  const View = $derived(pages[`.${pagePath(route)}/+page.svelte`]);
</script>

<AppShell {router} {session} refreshSession={async () => { session = startSessionReads(); }}>
  {#if View}<View params={{ runId: route.runId, connectionId: route.connectionId, view: route.view }} />{/if}
</AppShell>
