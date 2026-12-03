<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { ApiDto } from '../shared/api/schemas.js';
  import ActiveSessions from './ActiveSessions.svelte';
  import Workbench from './Workbench.svelte';
  import PlaceholderPage from './shell/PlaceholderPage.svelte';
  import Rail from './shell/Rail.svelte';
  import ScopePicker from './shell/ScopePicker.svelte';
  import TopBar from './shell/TopBar.svelte';
  import AccountMenu from './shell/AccountMenu.svelte';
  import Freshness from './shell/Freshness.svelte';
  import { accessProblem, readPortal } from './portal-read.js';
  import { requestAccessCheck, startAccessChecks } from './shell/access.js';
  import { buildCommands, type Command } from './shell/commands.js';
  import { provideShell } from './shell/context.js';
  import type { Freshness as FreshnessState } from './shell/freshness.js';
  import { icons } from './shell/icons.js';
  import { createKeyReader, shortcutLabel } from './shell/keys.js';
  import { shortcuts } from './shell/preferences.svelte.js';
  import { createNavigation } from './shell/navigation.svelte.js';
  import { lastConnectionOf, railEntries, railHref, routeOf, workbenchHref, type RailId } from './shell/routes.js';
  import { canonicalUrl, requestedScope, resolveScope, scopeStorageKey, type Connection } from './shell/scope.js';
  import './portal.css';

  const navigation = createNavigation();
  const route = $derived(routeOf(navigation.url));
  const address = $derived(navigation.url.href);
  const pageKey = $derived(`${route.page}:${navigation.visit}`);
  // Null until /api/connections answers with them; it stays null when signed out or when the read fails.
  let connections = $state.raw<readonly Connection[] | null>(null);
  let remembered = $state(sessionStorage.getItem(scopeStorageKey));
  // The scope this history entry showed, so Back and Forward bring it back; undefined when the shell hasn't recorded one on it.
  const recorded = $derived.by(() => {
    const entry = (navigation.state ?? {}) as { scope?: unknown };
    return typeof entry.scope === 'string' || entry.scope === null ? entry.scope : undefined;
  });
  const resolved = $derived(resolveScope({
    route, requested: requestedScope(navigation.url, route), stored: recorded === undefined ? remembered : recorded, connections,
  }));
  const scope = $derived(resolved.repoId);
  const scopeName = $derived(connections?.find((connection) => connection.repoId === scope)?.name ?? null);
  const hrefs = $derived.by(() => {
    void navigation.url;
    const targets = { scope, connections: connections ?? [], lastConnectionId: lastConnectionOf(sessionStorage.getItem('factory.last-workbench')) };
    return Object.fromEntries(railEntries.map(({ id }) => [id, railHref(id, targets)])) as Record<RailId, string>;
  });
  let build = $state<ApiDto<'build'> | null>(null);
  let me = $state<ApiDto<'me'> | null>(null);
  let copilot = $state<ApiDto<'copilotAccounts'> | null>(null);
  let railOpen = $state(false);
  let scopeOpen = $state(false);
  let paletteOpen = $state(false);
  let shortcutsOpen = $state(false);
  let Palette = $state<typeof import('./shell/CommandPalette.svelte').default | null>(null);
  let Shortcuts = $state<typeof import('./shell/ShortcutsDialog.svelte').default | null>(null);
  let StatisticsPage = $state<typeof import('./Statistics.svelte').default | null>(null);
  let ManagementPage = $state<typeof import('./settings/Management.svelte').default | null>(null);
  let SkillsPage = $state<typeof import('./settings/SkillsPage.svelte').default | null>(null);
  let McpServersPage = $state<typeof import('./settings/McpServersPage.svelte').default | null>(null);
  let accessVersion = $state(0);
  let checking = $state<ReadonlySet<string>>(new Set());
  let freshness = $state<FreshnessState | null>(null);
  const commands = $derived(buildCommands({ hrefs, connections, scope }));
  const summary = $derived.by(() => {
    if (connections === null) return null;
    const repos = connections.length === 1 ? '1 repository' : `${connections.length} repositories`;
    if (copilot === null) return repos;
    const accounts = copilot.items.length === 1 ? '1 Copilot account' : `${copilot.items.length} Copilot accounts`;
    return `${repos} · ${accounts}`;
  });
  const readKey = createKeyReader(() => shortcuts.mode);
  // A link asked for a repository that isn't one of the person's connections; said until the page remounts.
  let unknownRepository = $state(false);
  let signOutError = $state(false);
  let menu = $state<HTMLButtonElement>();
  let main: HTMLElement;
  let shownKey: string | undefined;
  let shellController: AbortController | null = null;
  let stopAccessChecks: (() => void) | null = null;

  provideShell({
    locationChanged: navigation.sync,
    get scope() { return scope; },
    get scopeName() { return scopeName; },
    setScope,
    get accessVersion() { return accessVersion; },
    checkAccess,
    reportFreshness(next) { freshness = next; },
  });

  function applyConnections(next: readonly Connection[]) {
    if (connections !== null && (
      next.length !== connections.length ||
      next.some((item) => connections?.find((prev) => prev.id === item.id)?.access !== item.access)
    )) {
      accessVersion += 1;
    }
    connections = next;
  }

  async function checkAccess(connectionId: string): Promise<void> {
    if (!shellController || shellController.signal.aborted) return;
    checking = new Set([...checking, connectionId]);
    try {
      const answer = await requestAccessCheck(connectionId, shellController.signal);
      if (Array.isArray(answer?.items)) applyConnections(answer.items);
    } catch (error) {
      if (accessProblem(error) === 'AUTH_REQUIRED') stopAccessChecks?.();
    } finally {
      const next = new Set(checking);
      next.delete(connectionId);
      checking = next;
    }
  }

  async function signOut() {
    if (!shellController || shellController.signal.aborted) return;
    signOutError = false;
    try {
      const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', shellController.signal);
      const response = await fetch('/api/auth/logout', {
        method: 'POST',
        headers: { 'X-CSRF-Token': csrfToken },
        signal: shellController.signal,
      });
      if (!response.ok) throw new Error('Sign out failed');
      me = null;
      connections = null;
      copilot = null;
      stopAccessChecks?.();
      stopAccessChecks = null;
      navigation.go('/settings');
    } catch {
      if (!shellController.signal.aborted) signOutError = true;
    }
  }

  function remember(repoId: string | null) {
    remembered = repoId;
    if (repoId === null) sessionStorage.removeItem(scopeStorageKey);
    else sessionStorage.setItem(scopeStorageKey, repoId);
  }

  function setScope(repoId: string | null) {
    unknownRepository = false;
    remember(repoId);
    const entry = { scope: repoId };
    const { view, scoped } = route;
    const target = view && connections?.find((connection) => connection.repoId === repoId);
    const canonical = scoped ? canonicalUrl(navigation.url, route, repoId) : null;
    if (view && target) {
      const same = target.id === route.connectionId;
      navigation.go(workbenchHref(target.id, view, navigation.url.searchParams.get('state') ?? undefined), { replace: same, remount: !same, state: entry });
    } else if (canonical) navigation.go(canonical.href, { remount: false, state: entry });
    // A page that stays records the choice on its own entry, whose recorded scope would otherwise win.
    else navigation.go(navigation.url.href, { replace: true, remount: false, state: entry });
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

  function runCommand(command: Command) {
    switch (command.action.kind) {
      case 'navigate': navigation.go(command.action.href); break;
      case 'scope': setScope(command.action.repoId); break;
      case 'check-access': void checkAccess(command.action.connectionId); break;
      case 'shortcuts': shortcutsOpen = true; break;
    }
  }

  function onWindowKeydown(event: KeyboardEvent) {
    const intent = readKey(event);
    if (!intent) return;
    event.preventDefault();
    switch (intent.kind) {
      case 'palette':
        shortcutsOpen = false;
        scopeOpen = false;
        paletteOpen = !paletteOpen;
        break;
      case 'scope': scopeOpen = true; break;
      case 'shortcuts':
        paletteOpen = false;
        scopeOpen = false;
        shortcutsOpen = true;
        break;
      case 'go': navigation.go(hrefs[intent.rail]); break;
    }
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
    if (paletteOpen && !Palette) void import('./shell/CommandPalette.svelte').then((mod) => { Palette = mod.default; });
  });

  $effect(() => {
    if (shortcutsOpen && !Shortcuts) void import('./shell/ShortcutsDialog.svelte').then((mod) => { Shortcuts = mod.default; });
  });

  $effect(() => {
    if (route.page === 'statistics' && !StatisticsPage) void import('./Statistics.svelte').then((mod) => { StatisticsPage = mod.default; });
    if (route.page === 'settings' && !ManagementPage) void import('./settings/Management.svelte').then((mod) => { ManagementPage = mod.default; });
    if (route.page === 'skills' && !SkillsPage) void import('./settings/SkillsPage.svelte').then((mod) => { SkillsPage = mod.default; });
    if (route.page === 'mcp-servers' && !McpServersPage) void import('./settings/McpServersPage.svelte').then((mod) => { McpServersPage = mod.default; });
  });

  $effect(() => {
    document.title = `${route.title} · Software Factory`;
  });

  // A navigation closes the narrow-window rail; recording the scope on the current entry isn't one.
  // If focus was inside the closing rail and the page isn't remounting, move it back to Menu instead of body.
  $effect(() => {
    void address;
    void navigation.visit;
    if (untrack(() => railOpen)) {
      railOpen = false;
      if (document.activeElement instanceof Element && document.activeElement.closest('#rail')) menu?.focus();
    }
  });

  $effect(() => {
    if (shownKey !== undefined && shownKey !== pageKey) {
      scrollTo(0, 0);
      main.focus({ preventScroll: true });
      scopeOpen = false;
      unknownRepository = false;
      signOutError = false;
    }
    shownKey = pageKey;
  });

  // After the effect above, so a remounting link to an unknown repository still says so.
  $effect(() => {
    if (connections === null) return;
    const { repoId, unknown } = resolved;
    if (unknown) unknownRepository = true;
    if (repoId !== remembered) remember(repoId);
    // The entry records the scope it shows. Then the next run finds it recorded, and the address canonical, so it stops.
    const canonical = canonicalUrl(navigation.url, route, repoId);
    if (canonical || recorded !== repoId) {
      navigation.go(canonical?.href ?? navigation.url.href, { replace: true, remount: false, state: { scope: repoId } });
    }
  });

  onMount(() => {
    const controller = new AbortController();
    shellController = controller;
    const wide = matchMedia('(min-width: 768px)');
    const syncWide = () => { if (wide.matches) railOpen = false; };
    wide.addEventListener('change', syncWide);
    fetch('/api/build', { signal: controller.signal })
      .then(async (response) => { if (response.ok && !controller.signal.aborted) build = await response.json(); })
      .catch(() => {});
    fetch('/api/me', { signal: controller.signal })
      .then(async (response) => {
        const body = response.ok ? await response.json() as Partial<ApiDto<'me'>> : null;
        if (!controller.signal.aborted && body?.user && typeof body.user.displayName === 'string') me = body as ApiDto<'me'>;
      })
      .catch(() => {});
    fetch('/api/copilot/accounts', { signal: controller.signal })
      .then(async (response) => {
        const body = response.ok ? await response.json() as Partial<ApiDto<'copilotAccounts'>> : null;
        if (!controller.signal.aborted && Array.isArray(body?.items)) copilot = body as ApiDto<'copilotAccounts'>;
      })
      .catch(() => {});
    // Any answer but a list of connections leaves them unknown.
    fetch('/api/connections', { signal: controller.signal })
      .then(async (response) => {
        const { items } = response.ok ? await response.json() as Partial<ApiDto<'connections'>> : {};
        if (!Array.isArray(items) || controller.signal.aborted) return;
        connections = items;
        stopAccessChecks = startAccessChecks(async () => {
          try {
            const answer = await requestAccessCheck(null, controller.signal);
            if (Array.isArray(answer?.items)) applyConnections(answer.items);
          } catch (error) {
            if (accessProblem(error) === 'AUTH_REQUIRED') stopAccessChecks?.();
          }
        });
      })
      .catch(() => {});
    return () => {
      wide.removeEventListener('change', syncWide);
      stopAccessChecks?.();
      stopAccessChecks = null;
      controller.abort();
      navigation.dispose();
    };
  });
</script>

<svelte:window onpopstate={() => { unknownRepository = false; }} onkeydown={onWindowKeydown} />
<svelte:document onclick={intercept} onfocusin={followFocus} />

<div class="shell">
  <a class="skip" href="#workspace">Skip to workspace</a>
  <Rail {route} {hrefs} {build} {summary} open={railOpen} onClose={closeRail} />
  <TopBar {railOpen} bind:menu onMenu={() => { railOpen = !railOpen; }}>
    {#snippet start()}
      <ScopePicker {connections} {scope} bind:open={scopeOpen} onChoose={setScope} {checking} onCheckAccess={checkAccess}
        shortcut={shortcutLabel('R', shortcuts.mode)} />
      <button class="palette-trigger" type="button" aria-haspopup="dialog" aria-keyshortcuts="Control+K Meta+K"
        onclick={() => { paletteOpen = true; }}>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.search} vector-effect="non-scaling-stroke" /></svg>
        <span class="search-label">Go to a page or repository…</span>
        <kbd>Ctrl K</kbd>
      </button>
    {/snippet}
    {#snippet end()}
      <Freshness {freshness} />
      <AccountMenu {me} {copilot} onSignOut={signOut} />
    {/snippet}
  </TopBar>
  {#if Palette}<Palette bind:open={paletteOpen} {commands} onRun={runCommand} />{/if}
  {#if Shortcuts}<Shortcuts bind:open={shortcutsOpen} />{/if}
  <main id="workspace" tabindex="-1" bind:this={main}>
    {#if signOutError}
      <p class="notice" role="alert">Sign out didn't go through. Try again.</p>
    {/if}
    {#if unknownRepository}
      <p class="notice" role="status">That link's repository isn't one of your connections, so all repositories are shown.</p>
    {/if}
    {#key pageKey}
      {#if route.page === 'workbench'}
        <Workbench />
      {:else if route.page === 'active-sessions'}
        <ActiveSessions />
      {:else if route.page === 'statistics'}
        {#if StatisticsPage}<StatisticsPage />{/if}
      {:else if route.page === 'settings'}
        {#if ManagementPage}<ManagementPage />{/if}
      {:else if route.page === 'skills'}
        {#if SkillsPage}<SkillsPage />{/if}
      {:else if route.page === 'mcp-servers'}
        {#if McpServersPage}<McpServersPage />{/if}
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
  .palette-trigger {
    display: inline-flex;
    align-items: center;
    gap: var(--space-2);
    min-inline-size: 0;
    max-inline-size: min(260px, 100%);
    color: var(--muted);
    font-weight: 400;
  }
  .palette-trigger svg { flex: none; inline-size: 16px; block-size: 16px; }
  .search-label { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .palette-trigger kbd {
    flex: none;
    padding: 1px var(--space-1);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--muted);
    font: var(--text-label)/1.2 var(--mono);
  }
  @media (max-width: 767.98px) {
    .shell { grid-template-columns: minmax(0, 1fr); }
    main { grid-column: 1; }
  }
</style>
