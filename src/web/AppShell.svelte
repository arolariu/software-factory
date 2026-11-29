<script lang="ts">
  import { onMount } from 'svelte';
  import type { ApiDto } from '../shared/api/schemas.js';
  import ActiveSessions from './ActiveSessions.svelte';
  import Statistics from './Statistics.svelte';
  import Workbench from './Workbench.svelte';
  import Management from './settings/Management.svelte';
  import PlaceholderPage from './shell/PlaceholderPage.svelte';
  import Rail from './shell/Rail.svelte';
  import ScopePicker from './shell/ScopePicker.svelte';
  import TopBar from './shell/TopBar.svelte';
  import { provideShell } from './shell/context.js';
  import { createNavigation } from './shell/navigation.svelte.js';
  import { lastConnectionOf, railEntries, railHref, routeOf, workbenchHref, type RailId } from './shell/routes.js';
  import { canonicalUrl, requestedScope, resolveScope, scopeStorageKey, type Connection } from './shell/scope.js';
  import './portal.css';

  const navigation = createNavigation();
  const route = $derived(routeOf(navigation.url));
  const pageKey = $derived(`${route.page}:${navigation.visit}`);
  // Null until /api/connections answers with them; it stays null when signed out or when the read fails.
  let connections = $state.raw<readonly Connection[] | null>(null);
  let remembered = $state(sessionStorage.getItem(scopeStorageKey));
  const resolved = $derived(resolveScope({ route, requested: requestedScope(navigation.url, route), stored: remembered, connections }));
  const scope = $derived(resolved.repoId);
  const scopeName = $derived(connections?.find((connection) => connection.repoId === scope)?.name ?? null);
  const hrefs = $derived.by(() => {
    void navigation.url;
    const targets = { scope, connections: connections ?? [], lastConnectionId: lastConnectionOf(sessionStorage.getItem('factory.last-workbench')) };
    return Object.fromEntries(railEntries.map(({ id }) => [id, railHref(id, targets)])) as Record<RailId, string>;
  });
  let build = $state<ApiDto<'build'> | null>(null);
  let railOpen = $state(false);
  let scopeOpen = $state(false);
  // A link asked for a repository that isn't one of the person's connections; said until the page remounts.
  let unknownRepository = $state(false);
  let menu = $state<HTMLButtonElement>();
  let main: HTMLElement;
  let shownKey: string | undefined;

  provideShell({
    locationChanged: navigation.sync,
    get scope() { return scope; },
    get scopeName() { return scopeName; },
    setScope,
  });

  function remember(repoId: string | null) {
    remembered = repoId;
    if (repoId === null) sessionStorage.removeItem(scopeStorageKey);
    else sessionStorage.setItem(scopeStorageKey, repoId);
  }

  function setScope(repoId: string | null) {
    remember(repoId);
    const { view, scoped } = route;
    if (view) {
      const target = connections?.find((connection) => connection.repoId === repoId);
      if (target) navigation.go(workbenchHref(target.id, view, navigation.url.searchParams.get('state') ?? undefined));
    } else if (scoped) {
      const canonical = canonicalUrl(navigation.url, route, repoId);
      if (canonical) navigation.go(canonical.href, { remount: false });
    }
  }

  function intercept(event: MouseEvent) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    if (!(event.target instanceof Element)) return;
    const link = event.target.closest('a[href]');
    if (!(link instanceof HTMLAnchorElement) || link.target || link.hasAttribute('download')) return;
    // The anchor's own parts never throw: they're empty for an address that doesn't parse.
    const { origin, pathname, search, hash } = link;
    if (origin !== location.origin || /^\/(?:api|auth|assets)\//.test(pathname)) return;
    if (hash && pathname === location.pathname && search === location.search) return;
    event.preventDefault();
    navigation.go(`${pathname}${search}${hash}`);
  }

  function closeRail() {
    railOpen = false;
    menu?.focus();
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
      scopeOpen = false;
      unknownRepository = false;
    }
    shownKey = pageKey;
  });

  // After the effect above, so a remounting link to an unknown repository still says so.
  $effect(() => {
    if (connections === null) return;
    const { repoId, unknown } = resolved;
    if (unknown) unknownRepository = true;
    if (repoId !== remembered) remember(repoId);
    const canonical = canonicalUrl(navigation.url, route, repoId);
    if (canonical) navigation.go(canonical.href, { replace: true, remount: false });
  });

  onMount(() => {
    const controller = new AbortController();
    fetch('/api/build', { signal: controller.signal })
      .then(async (response) => { if (response.ok) build = await response.json(); })
      .catch(() => {});
    // Any answer but a list of connections leaves them unknown.
    fetch('/api/connections', { signal: controller.signal })
      .then(async (response) => {
        const { items } = response.ok ? await response.json() as Partial<ApiDto<'connections'>> : {};
        if (Array.isArray(items)) connections = items;
      })
      .catch(() => {});
    return () => {
      controller.abort();
      navigation.dispose();
    };
  });
</script>

<svelte:document onclick={intercept} onfocusin={followFocus} />

<div class="shell">
  <a class="skip" href="#workspace">Skip to workspace</a>
  <Rail {route} {hrefs} {build} open={railOpen} onClose={closeRail} />
  <TopBar {railOpen} bind:menu onMenu={() => { railOpen = !railOpen; }}>
    {#snippet start()}
      <ScopePicker {connections} {scope} bind:open={scopeOpen} onChoose={setScope} />
    {/snippet}
  </TopBar>
  <main id="workspace" tabindex="-1" bind:this={main}>
    {#if unknownRepository}
      <p class="notice" role="status">That link's repository isn't one of your connections, so all repositories are shown.</p>
    {/if}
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
  main > .notice { margin-block-end: var(--space-4); border: 1px solid var(--line); border-radius: var(--radius); }
  @media (max-width: 767.98px) {
    .shell { grid-template-columns: minmax(0, 1fr); }
    main { grid-column: 1; }
  }
</style>
