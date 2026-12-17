<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { BuildDto } from '../../shared/core/schemas.js';
  import type { CopilotAccountsDto, CsrfDto, MeDto } from '../../shared/slices/identity/schemas.js';
  import type { ConnectionsDto } from '../../shared/slices/repositories/schemas.js';
  import type { AgentPage } from '../../shared/slices/agents/schemas.js';
  import type { McpServerPage } from '../../shared/slices/mcp-servers/schemas.js';
  import type { PluginPage } from '../../shared/slices/plugins/schemas.js';
  import type { SkillPage } from '../../shared/slices/skills/schemas.js';
  import ActiveSessionsPage from '../slices/tasks/ActiveSessionsPage.svelte';
  import OverviewPage from '../slices/overview/OverviewPage.svelte';
  import { formatCreditsCompact, type RunsOverview } from '../slices/runs/control-room-client.js';
  import WorkbenchPage from '../slices/workbench/WorkbenchPage.svelte';
  import {
    LAST_WORKBENCH_STORAGE_KEY,
    RUNNERS_POLL_MS,
    SCOPE_STORAGE_KEY,
    SUMMARY_POLL_MS,
    WIDE_SHELL_MEDIA_QUERY,
  } from './constants.js';
  import { createDrafts, provideShell } from './context.js';
  import { createConfirmController } from './feedback/confirm.svelte.js';
  import ConfirmDialog from './feedback/ConfirmDialog.svelte';
  import ToastHost from './feedback/ToastHost.svelte';
  import { createToastQueue } from './feedback/toasts.svelte.js';
  import { accessProblem, readCopilotCatalog, readOwner, readPortal, requestVersion } from './http/client.js';
  import AccountMenu from './layout/AccountMenu.svelte';
  import type { Freshness as FreshnessState } from './layout/freshness.js';
  import Freshness from './layout/Freshness.svelte';
  import PlaceholderPage from './layout/PlaceholderPage.svelte';
  import Rail, { type RailBadge } from './layout/Rail.svelte';
  import type { CopilotCredits } from './layout/rail-credits.js';
  import ScopePicker from './layout/ScopePicker.svelte';
  import TopBar from './layout/TopBar.svelte';
  import { requestAccessCheck, startAccessChecks } from './routing/access.js';
  import { buildCommands, type Command } from './routing/commands.js';
  import { createNavigation } from './routing/navigation.svelte.js';
  import { lastConnectionOf, railEntries, railHref, routeOf, settingsSection, workbenchHref, type RailId } from './routing/routes.js';
  import { canonicalUrl, requestedScope, resolveScope, type Connection } from './routing/scope.js';
  import { trackAction } from './telemetry/actions.js';
  import { tracedFetch } from './telemetry/fetch.js';
  import { icons } from './ui/icons.js';
  import { createKeyReader, shortcutLabel } from './ui/keys.js';
  import { shortcuts } from './ui/preferences.svelte.js';
  import { formatAiCreditsUsdEstimate } from './ui/units.js';
  import '../portal.css';

  const confirmation = createConfirmController();
  const navigation = createNavigation((reasons) => confirmation.ask({
    title: 'Discard unsaved changes?', message: 'Leaving will discard these changes.',
    detail: [...new Set(reasons)].join('\n'), tone: 'danger', cancelLabel: 'Keep editing', confirmLabel: 'Discard changes',
  }));
  const toasts = createToastQueue();
  const route = $derived(routeOf(navigation.url));
  const address = $derived(navigation.url.href);
  let workspaceVersion = $state(0);
  const pageKey = $derived(`${route.page}:${route.runId ?? route.connectionId ?? ''}:${navigation.visit}:${workspaceVersion}`);
  // Null until /api/connections answers with them; it stays null when signed out or when the read fails.
  let connections = $state.raw<readonly Connection[] | null>(null);
  let remembered = $state(sessionStorage.getItem(SCOPE_STORAGE_KEY));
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
    const targets = { scope, connections: connections ?? [], lastConnectionId: lastConnectionOf(sessionStorage.getItem(LAST_WORKBENCH_STORAGE_KEY)) };
    return Object.fromEntries(railEntries.map(({ id }) => [id, railHref(id, targets)])) as Record<RailId, string>;
  });
  let build = $state<BuildDto | null>(null);
  let me = $state<MeDto | null>(null);
  let drafts = createDrafts(() => !!me);
  function retireDrafts() {
    drafts.retire();
    drafts = createDrafts(() => !!me);
    workspaceVersion++;
  }

  function retireLostConnections(next: readonly Connection[]) {
    const lost = connections?.filter((previous) => previous.access === 'checked' &&
      !next.some((item) => item.id === previous.id && item.repoId === previous.repoId && item.access === 'checked'));
    if (!lost?.length) return;
    for (const connection of lost) drafts.retireConnection(connection.id);
    if ((route.scoped && (scope === null || lost.some((item) => item.repoId === scope))) ||
        route.page === 'run-detail' || route.page === 'jobs' ||
        (route.page === 'workbench' && lost.some((item) => item.id === route.connectionId))) {
      workspaceVersion++;
    }
  }
  let copilot = $state<CopilotAccountsDto | null>(null);
  let credits = $state<CopilotCredits | null>(null);
  let creditsLoading = $state(false);
  let runsSummary = $state<RunsOverview['summary'] | null>(null);
  let runsUnchecked = $state(0);
  let catalogs = $state<Partial<Record<RailId, RailBadge>>>({});
  let runnersOnline = $state<number | null>(null);
  let creditsTooltipDismissed = $state(false);
  let railOpen = $state(false);
  let scopeOpen = $state(false);
  let paletteOpen = $state(false);
  let shortcutsOpen = $state(false);
  let Palette = $state<typeof import('./feedback/CommandPalette.svelte').default | null>(null);
  let Shortcuts = $state<typeof import('./feedback/ShortcutsDialog.svelte').default | null>(null);
  let RunsPage = $state<typeof import('../slices/runs/RunsPage.svelte').default | null>(null);
  let RunDetailPage = $state<typeof import('../slices/runs/RunDetailPage.svelte').default | null>(null);
  let IssuesPage = $state<typeof import('../slices/issues/IssuesPage.svelte').default | null>(null);
  let PullRequestsPage = $state<typeof import('../slices/pull-requests/PullRequestsPage.svelte').default | null>(null);
  let InsightsPage = $state<typeof import('../slices/insights/InsightsPage.svelte').default | null>(null);
  let InformationPage = $state<typeof import('../slices/information/InformationPage.svelte').default | null>(null);
  let JobsPage = $state<typeof import('../slices/jobs/JobsPage.svelte').default | null>(null);
  let PluginsPage = $state<typeof import('../slices/plugins/PluginsPage.svelte').default | null>(null);
  let SettingsPage = $state<typeof import('../slices/settings/SettingsPage.svelte').default | null>(null);
  let AgentsPage = $state<typeof import('../slices/agents/AgentsPage.svelte').default | null>(null);
  let SkillsPage = $state<typeof import('../slices/skills/SkillsPage.svelte').default | null>(null);
  let McpServersPage = $state<typeof import('../slices/mcp-servers/McpServersPage.svelte').default | null>(null);
  let RunnersPage = $state<typeof import('../slices/runners/RunnersPage.svelte').default | null>(null);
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
  const badges = $derived.by<Partial<Record<RailId, RailBadge>>>(() => {
    const next = { ...catalogs };
    if (runsSummary && runsSummary.needsYouRuns > 0) {
      next.runs = {
        text: `${runsUnchecked > 0 ? '≥ ' : ''}${runsSummary.needsYouRuns}`,
        label: 'needing you',
        tone: runsSummary.needsYouHasDecision ? 'decision' : 'action',
      };
    } else if (runsSummary && runsSummary.runsInFlight > 0) {
      next.runs = { text: String(runsSummary.runsInFlight), label: 'in flight', tone: 'muted' };
    }
    if (runnersOnline !== null && runnersOnline > 0) next.runners = { text: String(runnersOnline), tone: 'muted' };
    return next;
  });
  const weeklyCreditsLabel = $derived.by(() => {
    if (!runsSummary) return null;
    const { measured, unmeasuredSessions } = runsSummary.credits;
    if (measured === null && unmeasuredSessions === 0) return null;
    return `${formatCreditsCompact(runsSummary.credits)} AI credits this week`;
  });
  const weeklyCreditsEstimate = $derived.by(() => {
    const estimate = formatAiCreditsUsdEstimate(runsSummary?.credits.measured);
    if (estimate === null) return null;
    return `Estimated ≈ ${estimate} USD (1 AI credit = ${formatAiCreditsUsdEstimate(1)})`;
  });
  function dismissCreditsTooltip(event: KeyboardEvent) {
    if (event.key !== 'Escape') return;
    creditsTooltipDismissed = true;
  }
  const readKey = createKeyReader(() => shortcuts.mode);
  // A link asked for a repository that isn't one of the person's connections; said until the page remounts.
  let unknownRepository = $state(false);
  let signOutError = $state(false);
  let menu = $state<HTMLButtonElement>();
  let main: HTMLElement;
  let shownKey: string | undefined;
  const shellController = new AbortController();
  let sessionController = new AbortController();
  let stopAccessChecks: (() => void) | null = null;
  let runnersTimer: ReturnType<typeof setInterval> | null = null;
  const creditLoads = requestVersion();

  function stopRunnersPoll() {
    if (runnersTimer !== null) {
      clearInterval(runnersTimer);
      runnersTimer = null;
    }
  }

  function startRunnersPoll() {
    if (runnersTimer !== null || shellController.signal.aborted) return;
    runnersTimer = setInterval(() => {
      if (!document.hidden) loadRunnersCount();
    }, RUNNERS_POLL_MS);
  }

  function loadRunnersCount() {
    const { signal } = sessionController;
    tracedFetch('/api/runners', { signal })
      .then(async (response) => {
        if (signal.aborted) return;
        if (response.status === 401) {
          runnersOnline = null;
          stopRunnersPoll();
          return;
        }
        if (!response.ok) return;
        const body = await response.json() as { runners?: { online?: boolean }[] };
        if (!signal.aborted && Array.isArray(body?.runners)) {
          runnersOnline = body.runners.filter((runner) => runner.online === true).length;
        }
      })
      .catch(() => {});
  }

  function loadRunsSummary() {
    const { signal } = sessionController;
    tracedFetch('/api/runs?range=7d', { signal })
      .then(async (response) => {
        if (!response.ok || signal.aborted) return;
        const body = await response.json() as Partial<RunsOverview>;
        if (!signal.aborted && body.summary) {
          runsSummary = body.summary;
          runsUnchecked = Array.isArray(body.unchecked) ? body.unchecked.length : 0;
        }
      })
      .catch(() => {});
  }

  function loadShellSummary() {
    if (connections && connections.length > 0) loadRunsSummary();
    loadRunnersCount();
  }

  async function loadCredits(accounts: CopilotAccountsDto) {
    const account = accounts.items.find((item) => item.id === accounts.defaultAccountId) ?? accounts.items[0];
    const ticket = creditLoads.next();
    credits = null;
    creditsLoading = !!account && account.state !== 'needs_auth';
    if (shellController.signal.aborted || !account || account.state === 'needs_auth') return;
    try {
      const { signal } = shellController;
      const catalog = await readCopilotCatalog(account.id, signal);
      if (!signal.aborted && creditLoads.current(ticket)) credits = catalog.credits;
    } catch {
      if (creditLoads.current(ticket) && !shellController.signal.aborted) credits = null;
    } finally {
      if (creditLoads.current(ticket) && !shellController.signal.aborted) creditsLoading = false;
    }
  }

  function catalogBadge(loaded: number, nextCursor: string | null): string {
    return `${loaded}${nextCursor ? '+' : ''}`;
  }

  async function loadCatalog(id: 'agents' | 'plugins' | 'skills' | 'mcp-servers', signal: AbortSignal) {
    const url = `/api/settings/${id}${id === 'plugins' ? '?archived=false' : ''}`;
    const [result] = await Promise.allSettled([readPortal<AgentPage | SkillPage | McpServerPage | PluginPage>(url, signal)]);
    if (signal.aborted) return;
    if (result.status === 'rejected' || !Array.isArray(result.value.items)) {
      if (result.status === 'fulfilled' || !accessProblem(result.reason)) {
        catalogs[id] = { text: '?', label: 'count unavailable' };
      }
      return;
    }
    const { items, nextCursor } = result.value;
    const needsSecret = id === 'plugins' ? items.filter((item) => 'needsSecret' in item && item.needsSecret).length : 0;
    if (needsSecret) {
      catalogs[id] = { text: catalogBadge(needsSecret, nextCursor), label: 'needing secret', tone: 'action' };
    } else if (items.length) {
      catalogs[id] = { text: catalogBadge(items.length, nextCursor) };
    }
  }

  function loadSession() {
    sessionController.abort();
    sessionController = new AbortController();
    const { signal } = sessionController;
    checking = new Set();
    catalogs = {};
    const accountTicket = creditLoads.next();
    credits = null;
    creditsLoading = true;
    void readOwner(signal).then((owner) => {
      if (signal.aborted) return;
      if (me && me.user.id !== owner?.user.id) retireDrafts();
      me = owner;
    }, () => {
      if (!signal.aborted) toasts.push({ tone: 'error', message: 'Could not refresh your account. Try again.' });
    });
    tracedFetch('/api/copilot/accounts', { signal })
      .then(async (response) => {
        const body = response.ok ? await response.json() as Partial<CopilotAccountsDto> : null;
        if (!signal.aborted && creditLoads.current(accountTicket)) {
          copilot = Array.isArray(body?.items) ? body as CopilotAccountsDto : null;
          if (copilot) void loadCredits(copilot);
          else {
            creditLoads.next();
            creditsLoading = false;
          }
        }
      })
      .catch(() => {
        if (!signal.aborted && creditLoads.current(accountTicket)) {
          creditLoads.next();
          credits = null;
          creditsLoading = false;
        }
      });
    tracedFetch('/api/connections', { signal })
      .then(async (response) => {
        if (!response.ok) {
          if (!signal.aborted && response.status === 401) {
            if (connections) retireDrafts();
            connections = null;
            runsSummary = null;
            runsUnchecked = 0;
            runnersOnline = null;
            stopRunnersPoll();
            stopAccessChecks?.();
            stopAccessChecks = null;
          }
          return;
        }
        const { items } = await response.json() as Partial<ConnectionsDto>;
        if (!Array.isArray(items) || signal.aborted) return;
        retireLostConnections(items);
        connections = items;
        startRunnersPoll();
        if (items.length > 0) {
          loadShellSummary();
          for (const id of ['agents', 'plugins', 'skills', 'mcp-servers'] as const) void loadCatalog(id, signal);
        } else {
          loadRunnersCount();
        }
        stopAccessChecks ??= startAccessChecks(() => performCheckAccess(null));
      })
      .catch(() => {});
  }

  provideShell({
    get drafts() { return drafts; },
    guardLeave: navigation.guardLeave,
    locationChanged: navigation.sync,
    get scope() { return scope; },
    get scopeName() { return scopeName; },
    setScope,
    get accessVersion() { return accessVersion; },
    checkAccess,
    reportFreshness(next) { freshness = next; },
    notifyToast({ kind, message }) { toasts.push({ tone: kind, message }); },
    pushToast: toasts.push,
    confirm: confirmation.ask,
    showToast: toasts.show,
    navigate: navigation.go,
    refreshSummary: loadShellSummary,
    refreshSession: loadSession,
  });

  function applyConnections(next: readonly Connection[]) {
    retireLostConnections(next);
    const changed = connections !== null && (
      next.length !== connections.length ||
      next.some((item) => connections?.find((prev) => prev.id === item.id)?.access !== item.access)
    );
    connections = next;
    if (changed) {
      accessVersion += 1;
      loadShellSummary();
    }
  }

  async function performCheckAccess(connectionId: string | null): Promise<void> {
    const { signal } = sessionController;
    if (connectionId !== null) checking = new Set([...checking, connectionId]);
    try {
      const answer = await requestAccessCheck(connectionId, signal);
      if (!signal.aborted && connections && Array.isArray(answer?.items)) applyConnections(answer.items);
    } catch (error) {
      if (signal.aborted) return;
      if (accessProblem(error) === 'AUTH_REQUIRED') {
        stopAccessChecks?.();
        stopAccessChecks = null;
      }
      if (connectionId !== null) toasts.push({ tone: 'error', message: 'Could not check repository access. Try again.' });
    } finally {
      if (!signal.aborted && connectionId !== null) {
        const next = new Set(checking);
        next.delete(connectionId);
        checking = next;
      }
    }
  }

  async function checkAccess(connectionId: string): Promise<void> {
    await trackAction('ui.action.work.access_check', { 'ui.component': 'AppShell', 'connection.id': connectionId }, () =>
      performCheckAccess(connectionId),
    );
  }

  async function signOut(component: 'AppShell' | 'Management' = 'AppShell') {
    if (!await navigation.confirmLeave()) return;
    signOutError = false;
    try {
      await trackAction('ui.action.auth.logout', { 'ui.component': component }, async (ctx) => {
        const { csrfToken } = await readPortal<CsrfDto>('/api/auth/csrf', shellController.signal, undefined, ctx);
        const response = await tracedFetch('/api/auth/logout', {
          method: 'POST',
          headers: { 'X-CSRF-Token': csrfToken },
          signal: shellController.signal,
        }, ctx);
        if (!response.ok) throw new Error('Sign out failed');
      });
      retireDrafts();
      me = null;
      connections = null;
      copilot = null;
      creditLoads.next();
      credits = null;
      creditsLoading = false;
      runsSummary = null;
      runsUnchecked = 0;
      sessionController.abort();
      catalogs = {};
      runnersOnline = null;
      stopRunnersPoll();
      stopAccessChecks?.();
      stopAccessChecks = null;
      navigation.go('/settings', { remount: false });
    } catch {
      if (!shellController.signal.aborted) signOutError = true;
    }
  }

  function openNeedsYou() {
    navigation.go('/runs?needs=1', { state: { scope: null } });
  }

  function remember(repoId: string | null) {
    remembered = repoId;
    if (repoId === null) sessionStorage.removeItem(SCOPE_STORAGE_KEY);
    else sessionStorage.setItem(SCOPE_STORAGE_KEY, repoId);
  }

  async function applyScope(repoId: string | null) {
    const { view, scoped } = route;
    const allowed = (!scoped && !view) || repoId === scope || navigation.confirmLeave();
    if (allowed !== true && !await allowed) return;
    unknownRepository = false;
    remember(repoId);
    const entry = { scope: repoId };
    const target = view && connections?.find((connection) => connection.repoId === repoId);
    const canonical = scoped ? canonicalUrl(navigation.url, route, repoId) : null;
    if (view && target) {
      const same = target.id === route.connectionId;
      navigation.go(workbenchHref(target.id, view, navigation.url.searchParams.get('state') ?? undefined), { replace: same, remount: false, state: entry });
    } else if (canonical) navigation.go(canonical.href, { remount: false, state: entry });
    // A page that stays records the choice on its own entry, whose recorded scope would otherwise win.
    else navigation.go(navigation.url.href, { replace: true, remount: false, state: entry });
  }

  function setScope(repoId: string | null) {
    void trackAction('ui.action.scope.change', {
      'ui.component': 'AppShell',
      'ui.scope_kind': repoId === null ? 'all' : 'repository',
    }, () => {
      applyScope(repoId);
    });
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

  function runCommand(command: Command): void | Promise<void> {
    switch (command.action.kind) {
      case 'navigate': navigation.go(command.action.href); break;
      case 'scope': applyScope(command.action.repoId); break;
      case 'check-access': return performCheckAccess(command.action.connectionId);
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
    if (paletteOpen && !Palette) void import('./feedback/CommandPalette.svelte').then((mod) => { Palette = mod.default; });
  });

  $effect(() => {
    if (shortcutsOpen && !Shortcuts) void import('./feedback/ShortcutsDialog.svelte').then((mod) => { Shortcuts = mod.default; });
  });

  $effect(() => {
    if (route.page === 'settings' && settingsSection(navigation.url.hash) === 'shortcuts') {
      shortcutsOpen = true;
    }
  });

  $effect(() => {
    if (route.page === 'runs' && !RunsPage) void import('../slices/runs/RunsPage.svelte').then((mod) => { RunsPage = mod.default; });
    if (route.page === 'run-detail' && !RunDetailPage) void import('../slices/runs/RunDetailPage.svelte').then((mod) => { RunDetailPage = mod.default; });
    if (route.page === 'issues' && !IssuesPage) void import('../slices/issues/IssuesPage.svelte').then((mod) => { IssuesPage = mod.default; });
    if (route.page === 'pull-requests' && !PullRequestsPage) void import('../slices/pull-requests/PullRequestsPage.svelte').then((mod) => { PullRequestsPage = mod.default; });
    if (route.page === 'insights' && !InsightsPage) void import('../slices/insights/InsightsPage.svelte').then((mod) => { InsightsPage = mod.default; });
    if (route.page === 'information' && !InformationPage) void import('../slices/information/InformationPage.svelte').then((mod) => { InformationPage = mod.default; });
    if (route.page === 'jobs' && !JobsPage) void import('../slices/jobs/JobsPage.svelte').then((mod) => { JobsPage = mod.default; });
    if (route.page === 'plugins' && !PluginsPage) void import('../slices/plugins/PluginsPage.svelte').then((mod) => { PluginsPage = mod.default; });
    if (route.page === 'settings' && !SettingsPage) void import('../slices/settings/SettingsPage.svelte').then((mod) => { SettingsPage = mod.default; });
    if (route.page === 'agents' && !AgentsPage) void import('../slices/agents/AgentsPage.svelte').then((mod) => { AgentsPage = mod.default; });
    if (route.page === 'skills' && !SkillsPage) void import('../slices/skills/SkillsPage.svelte').then((mod) => { SkillsPage = mod.default; });
    if (route.page === 'mcp-servers' && !McpServersPage) void import('../slices/mcp-servers/McpServersPage.svelte').then((mod) => { McpServersPage = mod.default; });
    if (route.page === 'runners' && !RunnersPage) void import('../slices/runners/RunnersPage.svelte').then((mod) => { RunnersPage = mod.default; });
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
    const wide = matchMedia(WIDE_SHELL_MEDIA_QUERY);
    const syncWide = () => { if (wide.matches) railOpen = false; };
    wide.addEventListener('change', syncWide);
    tracedFetch('/api/build', { signal: shellController.signal })
      .then(async (response) => { if (response.ok && !shellController.signal.aborted) build = await response.json(); })
      .catch(() => {});
    loadSession();
    const summaryTimer = setInterval(() => {
      if (document.visibilityState === 'visible' && connections && connections.length > 0) loadRunsSummary();
    }, SUMMARY_POLL_MS);
    return () => {
      clearInterval(summaryTimer);
      stopRunnersPoll();
      wide.removeEventListener('change', syncWide);
      stopAccessChecks?.();
      stopAccessChecks = null;
      confirmation.dispose();
      sessionController.abort();
      shellController.abort();
      navigation.dispose();
      toasts.dispose();
    };
  });
</script>

<svelte:window onpopstate={() => { unknownRepository = false; }} onkeydown={onWindowKeydown}
  onhashchange={() => { if (route.page === 'settings' && settingsSection(location.hash) === 'shortcuts') shortcutsOpen = true; }} />
<svelte:document onclick={intercept} onfocusin={followFocus} />

<div class="shell">
  <a class="skip" href="#workspace">Skip to workspace</a>
  <Rail {route} {hrefs} {build} {summary} {badges} {credits} {creditsLoading} open={railOpen} onClose={closeRail}
    onShortcuts={() => { if (railOpen) closeRail(); shortcutsOpen = true; }} />
  <TopBar {railOpen} bind:menu onMenu={() => { railOpen = !railOpen; }}>
    {#snippet start()}
      <ScopePicker {connections} {scope} bind:open={scopeOpen} onChoose={setScope} {checking} onCheckAccess={checkAccess}
        shortcut={shortcutLabel('R', shortcuts.mode)} />
      <button class="palette-trigger" type="button" aria-haspopup="dialog" aria-label="Go to a page or repository" aria-keyshortcuts="Control+K Meta+K"
        onclick={() => { paletteOpen = true; }}>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.search} vector-effect="non-scaling-stroke" /></svg>
        <span class="search-label">Go to a page or repository…</span>
        <kbd>Ctrl K</kbd>
      </button>
    {/snippet}
    {#snippet end()}
      <Freshness {freshness} />
      {#if runsSummary && runsSummary.needsYouRuns > 0}
        <button type="button" class="needs-pill" data-decision={runsSummary.needsYouHasDecision ? 'true' : 'false'}
          data-numeric onclick={openNeedsYou}>
          {`${runsUnchecked > 0 ? '≥ ' : ''}${runsSummary.needsYouRuns} ${runsSummary.needsYouRuns === 1 ? 'needs you' : 'need you'}`}
        </button>
      {/if}
      {#if weeklyCreditsLabel}
        <span class="credits-wrap" data-dismissed={creditsTooltipDismissed}>
          <a class="credits-pill" href={hrefs.insights} data-numeric
            onmouseenter={() => { creditsTooltipDismissed = false; }}
            onfocus={() => { creditsTooltipDismissed = false; }} onkeydown={dismissCreditsTooltip}
            aria-describedby={weeklyCreditsEstimate ? 'weekly-credits-estimate' : undefined}>{weeklyCreditsLabel}</a>
          {#if weeklyCreditsEstimate}
            <span class="credits-tooltip" id="weekly-credits-estimate" role="tooltip">{weeklyCreditsEstimate}</span>
          {/if}
        </span>
      {/if}
      <AccountMenu {me} {copilot} onSignOut={signOut} />
    {/snippet}
  </TopBar>
  <ConfirmDialog controller={confirmation} />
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
      {#if route.page === 'overview'}
        <OverviewPage connectionsCount={connections?.length ?? null} copilotCount={copilot?.items.length ?? null} />
      {:else if route.page === 'runs'}
        {#if RunsPage}<RunsPage />{/if}
      {:else if route.page === 'run-detail' && route.runId}
        {#if RunDetailPage}<RunDetailPage runId={route.runId} />{/if}
      {:else if route.page === 'issues'}
        {#if IssuesPage}<IssuesPage />{/if}
      {:else if route.page === 'pull-requests'}
        {#if PullRequestsPage}<PullRequestsPage />{/if}
      {:else if route.page === 'insights'}
        {#if InsightsPage}<InsightsPage />{/if}
      {:else if route.page === 'workbench'}
        <WorkbenchPage />
      {:else if route.page === 'active-sessions'}
        <ActiveSessionsPage />
      {:else if route.page === 'information'}
        {#if InformationPage}<InformationPage />{/if}
      {:else if route.page === 'jobs'}
        {#if JobsPage}<JobsPage />{/if}
      {:else if route.page === 'plugins'}
        {#if PluginsPage}<PluginsPage />{/if}
      {:else if route.page === 'settings'}
        {#if SettingsPage}<SettingsPage initialHash={navigation.url.hash} onSignOut={() => signOut('Management')} />{/if}
      {:else if route.page === 'agents'}
        {#if AgentsPage}<AgentsPage />{/if}
      {:else if route.page === 'skills'}
        {#if SkillsPage}<SkillsPage />{/if}
      {:else if route.page === 'mcp-servers'}
        {#if McpServersPage}<McpServersPage />{/if}
      {:else if route.page === 'runners'}
        {#if RunnersPage}<RunnersPage />{/if}
      {:else}
        <PlaceholderPage {hrefs} />
      {/if}
    {/key}
  </main>
  <ToastHost {toasts} />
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
    inline-size: min(23vw, 290px);
    border-color: var(--line);
    color: var(--muted);
    font-weight: 400;
  }
  .palette-trigger svg { flex: none; inline-size: 16px; block-size: 16px; }
  .search-label { min-inline-size: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .palette-trigger kbd {
    flex: none;
    margin-inline-start: auto;
    padding: 1px var(--space-1);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--muted);
    font: var(--text-label)/1.2 var(--mono);
  }
  .needs-pill {
    display: inline-flex;
    align-items: center;
    min-height: var(--target);
    padding: 0 var(--space-3);
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--ink);
    font-size: var(--text-label);
    font-weight: 650;
    white-space: nowrap;
  }
  .needs-pill:hover { background: var(--quiet); }
  .needs-pill[data-decision='true'] {
    border-color: transparent;
    background: var(--amber-fill);
    color: var(--amber-ink);
  }
  .needs-pill[data-decision='true']:hover {
    background: color-mix(in srgb, var(--amber-fill) 82%, var(--amber-mark) 18%);
  }
  .credits-pill {
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 600;
    text-decoration: none;
    white-space: nowrap;
  }
  .credits-pill:hover { color: var(--link); text-decoration: underline; }
  .credits-wrap { position: relative; display: inline-flex; }
  .credits-tooltip {
    position: absolute;
    z-index: 4;
    inset-block-start: 100%;
    inset-inline-end: 0;
    visibility: hidden;
    inline-size: max-content;
    max-inline-size: min(260px, 80vw);
    padding: var(--space-2) var(--space-3);
    border: 1px solid var(--stroke);
    border-radius: var(--radius);
    background: var(--ink);
    color: var(--surface);
    font-size: var(--text-label);
    font-weight: 400;
    opacity: 0;
    white-space: nowrap;
  }
  .credits-wrap[data-dismissed='false']:hover .credits-tooltip,
  .credits-wrap[data-dismissed='false']:focus-within .credits-tooltip { visibility: visible; opacity: 1; }
  @media (max-width: 1240px) {
    .palette-trigger kbd { display: none; }
    .palette-trigger { inline-size: min(16vw, 175px); }
  }
  @media (max-width: 1040px) {
    .palette-trigger { inline-size: var(--control); padding: 0; justify-content: center; }
    .search-label { display: none; }
  }
  @media (max-width: 767.98px) {
    .shell { grid-template-columns: minmax(0, 1fr); }
    main { grid-column: 1; padding: var(--space-3); }
    .credits-pill { white-space: normal; }
    .credits-tooltip { white-space: normal; }
  }
</style>
