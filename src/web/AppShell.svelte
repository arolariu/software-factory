<script lang="ts">
  import { onMount } from 'svelte';
  import type { ApiDto } from '../shared/api/schemas.js';
  import ActiveSessions from './ActiveSessions.svelte';
  import Statistics from './Statistics.svelte';
  import Workbench from './Workbench.svelte';
  import Management from './settings/Management.svelte';
  import PlaceholderPage from './shell/PlaceholderPage.svelte';
  import Rail from './shell/Rail.svelte';
  import TopBar from './shell/TopBar.svelte';
  import { provideShell } from './shell/context.js';
  import { createNavigation } from './shell/navigation.svelte.js';
  import { lastConnectionOf, railEntries, railHref, routeOf, type RailId } from './shell/routes.js';
  import './portal.css';

  const navigation = createNavigation();
  const route = $derived(routeOf(navigation.url));
  const pageKey = $derived(`${route.page}:${navigation.visit}`);
  const hrefs = $derived.by(() => {
    void navigation.url;
    const targets = { scope: null, connections: [], lastConnectionId: lastConnectionOf(sessionStorage.getItem('factory.last-workbench')) };
    return Object.fromEntries(railEntries.map(({ id }) => [id, railHref(id, targets)])) as Record<RailId, string>;
  });
  let build = $state<ApiDto<'build'> | null>(null);
  let railOpen = $state(false);
  let shell: HTMLDivElement;
  let main: HTMLElement;
  let shownKey: string | undefined;

  provideShell({ locationChanged: navigation.sync });

  function intercept(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest('a[href]');
    if (!(link instanceof HTMLAnchorElement) || link.target || link.hasAttribute('download')) return;
    const url = new URL(link.href);
    if (url.origin !== location.origin || /^\/(?:api|auth|assets)\//.test(url.pathname)) return;
    if (url.hash && url.pathname === location.pathname && url.search === location.search) return;
    event.preventDefault();
    navigation.go(url.href);
  }

  function closeRail() {
    railOpen = false;
    shell.querySelector<HTMLElement>('[aria-controls="rail"]')?.focus();
  }

  // Focus that leaves the narrow-window rail would land behind it, so the rail closes.
  function followFocus(event: FocusEvent) {
    if (railOpen && !(event.target instanceof Element && event.target.closest('#rail'))) railOpen = false;
  }

  $effect(() => {
    document.title = `${route.title} · Software Factory`;
  });

  $effect(() => {
    void navigation.url;
    railOpen = false;
  });

  $effect(() => {
    if (shownKey !== undefined && shownKey !== pageKey) {
      scrollTo(0, 0);
      main.focus({ preventScroll: true });
    }
    shownKey = pageKey;
  });

  onMount(() => {
    const controller = new AbortController();
    fetch('/api/build', { signal: controller.signal })
      .then(async (response) => { if (response.ok) build = await response.json(); })
      .catch(() => {});
    return () => {
      controller.abort();
      navigation.dispose();
    };
  });
</script>

<svelte:document onclick={intercept} onfocusin={followFocus} />

<div class="shell" bind:this={shell}>
  <a class="skip" href="#workspace">Skip to workspace</a>
  <Rail {route} {hrefs} {build} open={railOpen} onClose={closeRail} />
  <TopBar {railOpen} onMenu={() => { railOpen = !railOpen; }} />
  <main id="workspace" tabindex="-1" bind:this={main}>
    {#key pageKey}
      {#if route.page === 'workbench'}
        <Workbench />
      {:else if route.page === 'active-sessions'}
        <ActiveSessions />
      {:else if route.page === 'statistics'}
        <Statistics />
      {:else if route.page === 'settings'}
        <Management />
      {:else}
        <PlaceholderPage page={route.page} {hrefs} />
      {/if}
    {/key}
  </main>
</div>

<style>
  .shell { display: grid; grid-template: auto 1fr / 208px minmax(0, 1fr); min-block-size: 100dvh; }
  .skip { position: absolute; z-index: 4; inset: var(--space-3) auto auto var(--space-3); padding: var(--space-3) var(--space-5); background: var(--surface); transform: translateY(-200%); }
  .skip:focus { transform: none; }
  main { grid-column: 2; min-inline-size: 0; padding: 13px 17px; }
  main:focus { outline: none; }
  @media (max-width: 767.98px) {
    .shell { grid-template-columns: minmax(0, 1fr); }
    main { grid-column: 1; }
  }
</style>
