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
  import { formatCreditsCompact, isRunTerminal, stageLabel } from '../slices/runs/control-room-client.js';
  import WorkbenchPage from '../slices/workbench/WorkbenchPage.svelte';
  import {
    LAST_WORKBENCH_STORAGE_KEY,
    SCOPE_STORAGE_KEY,
    SUMMARY_POLL_MS,
    WIDE_SHELL_MEDIA_QUERY,
  } from './constants.js';
  import { createDrafts, provideShell, type AccessProgress } from './context.js';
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
  import {
    canCheckAccess, currentAccessTarget, reconcileConnections, requestAccessCheck, startAccessChecks, type ConnectionSnapshot,
  } from './routing/access.js';
  import { buildCommands, type Command } from './routing/commands.js';
  import { createNavigation, restoreScroll } from './routing/navigation.svelte.js';
  import { lastConnectionOf, railEntries, railHref, routeOf, settingsSection, workbenchHref, type RailId } from './routing/routes.js';
  import { canonicalUrl, requestedScope, resolveScope, sameConnectionBinding, type Connection } from './routing/scope.js';
  import { trackAction } from './telemetry/actions.js';
  import { tracedFetch } from './telemetry/fetch.js';
  import { icons } from './ui/icons.js';
  import { tooltip } from './ui/tooltip.svelte.js';
  import TooltipHost from './ui/TooltipHost.svelte';
  import { createShellPulse } from './shell-pulse.svelte.js';
  import ShellActivity from './layout/ShellActivity.svelte';
  import ShellBanners, { type ReloadWork } from './layout/ShellBanners.svelte';
  import ErrorBoundary from './ui/ErrorBoundary.svelte';
  import { createKeyReader, goTargets, isEditable, paletteShortcutLabel, sequenceTimeout, shortcutLabel, singleKeyLabel } from './ui/keys.js';
  import { preferences, shortcuts } from './ui/preferences.svelte.js';
  import '../portal.css';

  const confirmation = createConfirmController();
  let review = $state.raw<ReloadWork | null>(null);
  const ask: typeof confirmation.ask = (request) => review ? Promise.resolve(false) : confirmation.ask(request);
  const navigation = createNavigation((reasons) => ask({
    title: 'Discard unsaved changes?', message: 'Leaving will discard these changes.',
    detail: [...new Set(reasons)].join('\n'), tone: 'danger', cancelLabel: 'Keep editing', confirmLabel: 'Discard changes',
  }), () => drafts.queues, () => drafts.areas().length > 0);
  const toasts = createToastQueue();
  const pulse = createShellPulse(isRunTerminal);
  const route = $derived(routeOf(navigation.url));
  const address = $derived(navigation.url.href);
  let workspaceVersion = $state(0);
  const pageKey = $derived(`${route.page}:${route.runId ?? route.connectionId ?? ''}:${navigation.visit}:${workspaceVersion}`);
  // Null until /api/connections answers with them; it stays null when signed out or when the read fails.
  let connectionSnapshot = $state.raw<ConnectionSnapshot | null>(null);
  const connections = $derived(connectionSnapshot?.items ?? null);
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
  let deviceLabel = $state('');
  let drafts = createDrafts(() => !!me);
  // A live editor can load before the owner is known. It cannot park work yet.
  navigation.guardLeave(() => !me && drafts.hasLiveEdits());
  function retireDrafts() {
    review = null;
    deviceLabel = '';
    accessBatch = [];
    accessExpired = false;
    pulse.clearSession();
    toasts.dispose();
    confirmation.resolve(false);
    drafts.retire();
    drafts = createDrafts(() => !!me);
    workspaceVersion++;
  }

  function retireLostConnections(next: readonly Connection[]) {
    const lost = connections?.filter((previous) => previous.access === 'checked' &&
      !next.some((item) => sameConnectionBinding(item, previous) && item.access === 'checked'));
    if (!lost?.length) return;
    review = null;
    pulse.recordOverview({});
    pulse.dismissAuthRescue();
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
  const runsSummary = $derived(pulse.summary);
  let catalogs = $state<Partial<Record<RailId, RailBadge>>>({});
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
  type AccessEntry = { target: Connection | undefined; state: AccessProgress['state'] };
  let accessBatch = $state<AccessEntry[]>([]);
  let accessExpired = $state(false);
  const accessProgress = $derived(accessBatch.flatMap(({ target, state }) => target ? [{ id: target.id, state }] : []));
  const confirmed = $derived(accessBatch.filter((item) => item.state === 'checked'));
  const unconfirmed = $derived(accessBatch.filter((item) => item.state === 'unconfirmed'));
  const completed = $derived(confirmed.length + unconfirmed.length);
  let freshness = $state<FreshnessState | null>(null);
  const commands = $derived(buildCommands({ hrefs, connections, scope, mode: shortcuts.mode, activeRuns: pulse.activeRuns,
    nextDecision: pulse.needsYouQueue.find((item) => item.decisionLabel), railCollapsed: preferences.railCollapsed }));
  const toggleRail = () => preferences.setRailCollapsed(!preferences.railCollapsed);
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
        text: `${pulse.unchecked > 0 ? '≥ ' : ''}${runsSummary.needsYouRuns}`,
        label: 'needing you',
        tone: runsSummary.needsYouHasDecision ? 'decision' : 'action',
      };
    } else if (runsSummary && runsSummary.runsInFlight > 0) {
      next.runs = { text: String(runsSummary.runsInFlight), label: 'in flight', tone: 'muted' };
    }
    if (pulse.runnersOnline) next.runners = { text: String(pulse.runnersOnline), tone: 'muted' };
    return next;
  });
  const readKey = createKeyReader(() => shortcuts.mode);
  let guide = $state<{ href: string; mode: typeof shortcuts.mode }>();

  function cancelGuide() {
    readKey.cancelPending();
    guide = undefined;
  }

  $effect(() => {
    if (!guide) return;
    if (guide.href !== navigation.url.href || guide.mode !== shortcuts.mode ||
        confirmation.active || review || shortcutsOpen || paletteOpen || scopeOpen) return cancelGuide();
    const timer = setTimeout(cancelGuide, sequenceTimeout);
    return () => clearTimeout(timer);
  });
  // A link asked for a repository that isn't one of the person's connections; said until the page remounts.
  let unknownRepository = $state(false);
  let signOutError = $state(false);
  let menu = $state<HTMLButtonElement>();
  let main: HTMLElement;
  let shownKey: string | undefined;
  const shellController = new AbortController();
  let sessionController = new AbortController();
  let stopAccessChecks: (() => void) | null = null;
  const creditLoads = requestVersion();

  function loadShellSummary() {
    if (connections?.length) void pulse.loadSummary(sessionController.signal);
    else pulse.recordOverview({});
    void pulse.loadRunners(sessionController.signal);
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
    accessBatch = [];
    accessExpired = false;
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
    const atStart = connectionSnapshot;
    tracedFetch('/api/connections', { signal })
      .then(async (response) => {
        if (!response.ok) {
          if (!signal.aborted && response.status === 401) {
            if (connections) retireDrafts();
            connectionSnapshot = null;
            pulse.clearSession();
            stopAccessChecks?.();
            stopAccessChecks = null;
          }
          return;
        }
        const { items } = await response.json() as Partial<ConnectionsDto>;
        if (!Array.isArray(items) || signal.aborted) return;
        pulse.startRunners(signal);
        applyConnections(atStart, items, true);
        if (connections?.length) {
          for (const id of ['agents', 'plugins', 'skills', 'mcp-servers'] as const) void loadCatalog(id, signal);
        }
        stopAccessChecks ??= startAccessChecks(() => performCheckAccess(null));
      })
      .catch(() => {});
  }

  provideShell({
    pulse,
    reportDeviceLabel(label) { deviceLabel = label; },
    get drafts() { return drafts; },
    guardLeave: navigation.guardLeave,
    locationChanged: navigation.sync,
    get scope() { return scope; },
    get scopeName() { return scopeName; },
    setScope,
    get accessVersion() { return accessVersion; },
    checkAccess,
    checkRemaining,
    get accessProgress() { return accessProgress; },
    reportFreshness(next) { freshness = next; },
    notifyToast({ kind, message }) { toasts.push({ tone: kind, message }); },
    pushToast: toasts.push,
    confirm: ask,
    showToast: toasts.show,
    navigate: navigation.go,
    refreshSummary: loadShellSummary,
    refreshSession: loadSession,
  });

  function applyConnections(atStart: ConnectionSnapshot | null, returned: readonly Connection[], refreshSummary = false) {
    const next = reconcileConnections(atStart, connectionSnapshot, returned);
    retireLostConnections(next.items);
    for (const item of accessBatch) {
      if (!item.target) continue;
      item.target = currentAccessTarget(item.target, next.items);
      if (item.target?.state === 'connected' && item.target.access === 'checked') item.state = 'checked';
      else if (!canCheckAccess(item.target) || item.state === 'checked') item.state = 'unconfirmed';
    }
    connectionSnapshot = next;
    if (next.accessChanged) accessVersion += 1;
    if (next.accessChanged || refreshSummary) loadShellSummary();
  }

  async function performCheckAccess(connectionId: string | null, entry?: AccessEntry): Promise<void> {
    const { signal } = sessionController;
    const owner = drafts;
    const atStart = connectionSnapshot;
    const target = entry ? entry.target : connectionId === null ? undefined : atStart?.byId.get(connectionId)?.repo;
    const currentSession = () => !signal.aborted && drafts === owner && !accessExpired;
    const eligible = () => currentSession() && (!entry || (accessBatch.includes(entry) && entry.state === 'checking')) &&
      (connectionId === null || !!target && !!connections && canCheckAccess(currentAccessTarget(target, connections)));
    if (!eligible() || (connectionId !== null && checking.has(connectionId))) return;
    if (connectionId !== null) checking = new Set([...checking, connectionId]);
    try {
      const answer = await requestAccessCheck(connectionId, signal, undefined, eligible);
      if (currentSession() && connections && Array.isArray(answer?.items)) applyConnections(atStart, answer.items);
    } catch (error) {
      if (!currentSession()) return;
      if (accessProblem(error) === 'AUTH_REQUIRED') {
        stopAccessChecks?.();
        stopAccessChecks = null;
        accessExpired = accessBatch.length > 0;
        accessBatch = [];
      }
      if (connectionId !== null && !entry && !accessExpired) toasts.push({ tone: 'error', message: 'Could not check repository access. Try again.' });
    } finally {
      if (!signal.aborted && connectionId !== null) {
        const next = new Set(checking);
        next.delete(connectionId);
        checking = next;
      }
    }
  }

  async function checkRemaining(ids: readonly string[]): Promise<void> {
    const { signal } = sessionController;
    const listed = connectionSnapshot?.byId;
    if (signal.aborted || !listed || completed < accessBatch.length) return;
    if (!stopAccessChecks) { accessExpired = true; return; }
    const targets = [...new Set(ids)].filter((id) => !checking.has(id) && canCheckAccess(listed.get(id)?.repo));
    if (!targets.length) return;
    accessBatch = targets.map((id) => ({ target: listed.get(id)?.repo, state: 'waiting' }));
    const batch = accessBatch;
    for (const item of batch) {
      if (signal.aborted || batch !== accessBatch) return;
      if (!item.target || item.state !== 'waiting') continue;
      item.state = 'checking';
      await performCheckAccess(item.target.id, item);
      if (item.state === 'checking') item.state = 'unconfirmed';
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
      connectionSnapshot = null;
      copilot = null;
      creditLoads.next();
      credits = null;
      creditsLoading = false;
      sessionController.abort();
      catalogs = {};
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
      case 'toggle-rail': toggleRail(); break;
    }
  }

  function onWindowKeydown(event: KeyboardEvent) {
    if (guide && (event.key === 'Escape' || event.isComposing)) return cancelGuide();
    if (event.defaultPrevented || event.isComposing || confirmation.active || review) return;
    const intent = readKey(event);
    if (!readKey.awaitingTarget()) guide = undefined;
    else if (event.code === 'KeyG' && !event.repeat) guide = { href: navigation.url.href, mode: shortcuts.mode };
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
    if (guide && (isEditable(event.target) || (event.target instanceof Element && event.target.closest('dialog, [role=dialog]')))) cancelGuide();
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

  let loadingView = $state(false), viewFailed = $state(false), retryView = $state(0);
  function loadView() {
    if (route.page === 'runs' && !RunsPage) return import('../slices/runs/RunsPage.svelte').then((mod) => { RunsPage = mod.default; });
    if (route.page === 'run-detail' && !RunDetailPage) return import('../slices/runs/RunDetailPage.svelte').then((mod) => { RunDetailPage = mod.default; });
    if (route.page === 'issues' && !IssuesPage) return import('../slices/issues/IssuesPage.svelte').then((mod) => { IssuesPage = mod.default; });
    if (route.page === 'pull-requests' && !PullRequestsPage) return import('../slices/pull-requests/PullRequestsPage.svelte').then((mod) => { PullRequestsPage = mod.default; });
    if (route.page === 'insights' && !InsightsPage) return import('../slices/insights/InsightsPage.svelte').then((mod) => { InsightsPage = mod.default; });
    if (route.page === 'information' && !InformationPage) return import('../slices/information/InformationPage.svelte').then((mod) => { InformationPage = mod.default; });
    if (route.page === 'jobs' && !JobsPage) return import('../slices/jobs/JobsPage.svelte').then((mod) => { JobsPage = mod.default; });
    if (route.page === 'plugins' && !PluginsPage) return import('../slices/plugins/PluginsPage.svelte').then((mod) => { PluginsPage = mod.default; });
    if (route.page === 'settings' && !SettingsPage) return import('../slices/settings/SettingsPage.svelte').then((mod) => { SettingsPage = mod.default; });
    if (route.page === 'agents' && !AgentsPage) return import('../slices/agents/AgentsPage.svelte').then((mod) => { AgentsPage = mod.default; });
    if (route.page === 'skills' && !SkillsPage) return import('../slices/skills/SkillsPage.svelte').then((mod) => { SkillsPage = mod.default; });
    if (route.page === 'mcp-servers' && !McpServersPage) return import('../slices/mcp-servers/McpServersPage.svelte').then((mod) => { McpServersPage = mod.default; });
    if (route.page === 'runners' && !RunnersPage) return import('../slices/runners/RunnersPage.svelte').then((mod) => { RunnersPage = mod.default; });
    return undefined;
  }
  $effect(() => {
    void retryView;
    loadingView = viewFailed = false;
    const pending = loadView();
    if (!pending) return;
    let current = true;
    const delay = setTimeout(() => { loadingView = true; }, 150);
    void pending.catch(() => {
      clearTimeout(delay);
      if (current) { loadingView = false; viewFailed = true; }
    });
    return () => { clearTimeout(delay); current = false; };
  });

  $effect(() => {
    const count = pulse.backgroundAttention;
    document.title = `${count ? `(${pulse.unchecked ? '≥' : ''}${count}) ` : ''}${route.title} · Software Factory`;
    if (!count) return;
    const icon = document.createElement('link');
    icon.rel = 'icon';
    icon.href = `data:image/svg+xml,${encodeURIComponent('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 32 32"><path fill="#413a9d" d="M2 9 16 1l14 8-14 8zM2 12l6 3.5V28l-6-3.5zM10 17l6 3.5V31l-6-3.5zM18 19l12-7v6l-12 7z"/><circle cx="25" cy="24" r="7" fill="#c27a1a"/></svg>')}`;
    document.head.append(icon);
    return () => icon.remove();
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
    let stop: (() => void) | undefined;
    if (shownKey !== undefined && shownKey !== pageKey) {
      review = null;
      pulse.dismissAuthRescue();
      stop = restoreScroll(main, navigation.scrollTarget ?? 0);
      main.focus({ preventScroll: true });
      scopeOpen = false;
      unknownRepository = false;
      signOutError = false;
    }
    shownKey = pageKey;
    return stop;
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
    document.addEventListener('compositionstart', cancelGuide, { signal: shellController.signal });
    // A pending G chord wins over row shortcuts; editor chords still run before the palette.
    window.addEventListener('keydown', (event) => {
      if (review && event.key === 'Escape') event.stopPropagation();
      if (!event.ctrlKey && !event.metaKey && readKey.awaitingTarget() && goTargets[event.code]) onWindowKeydown(event);
    }, { capture: true, signal: shellController.signal });
    const wide = matchMedia(WIDE_SHELL_MEDIA_QUERY);
    const syncWide = () => { if (wide.matches) railOpen = false; };
    wide.addEventListener('change', syncWide);
    tracedFetch('/api/build', { signal: shellController.signal })
      .then(async (response) => {
        if (!response.ok) return;
        const loaded: BuildDto = await response.json();
        if (shellController.signal.aborted) return;
        build = loaded;
        pulse.recordInitialBuild(loaded.revision);
      })
      .catch(() => { if (!shellController.signal.aborted) void pulse.checkHealth(); });
    loadSession();
    const summaryTimer = setInterval(() => {
      if (connections?.length && !pulse.offline) void pulse.loadSummary(sessionController.signal);
    }, SUMMARY_POLL_MS);
    return () => {
      clearInterval(summaryTimer);
      pulse.dispose();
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

<div class="shell" class:collapsed={preferences.railCollapsed} data-density={preferences.listDensity}>
  <a class="skip" href="#workspace">Skip to workspace</a>
  <Rail {route} {hrefs} {build} {summary} {badges} {credits} {creditsLoading} open={railOpen} onClose={closeRail}
    collapsed={preferences.railCollapsed} onToggleCollapse={toggleRail}
    onShortcuts={() => { if (railOpen) closeRail(); shortcutsOpen = true; }} />
  <TopBar {railOpen} bind:menu onMenu={() => { railOpen = !railOpen; }}>
    {#snippet start()}
      <ScopePicker {connections} {scope} repoCounts={pulse.repoCounts} bind:open={scopeOpen} onChoose={setScope} {checking} onCheckAccess={checkAccess}
        shortcut={shortcutLabel('R', shortcuts.mode)} />
      <button class="palette-trigger" type="button" aria-haspopup="dialog" aria-label="Go to a page or repository" aria-keyshortcuts="Control+K Meta+K"
        {@attach tooltip('Search pages, runs, repositories and actions')}
        onclick={() => { paletteOpen = true; }}>
        <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"><path d={icons.search} vector-effect="non-scaling-stroke" /></svg>
        <span class="search-label">Go to a page or repository…</span>
        <kbd>{paletteShortcutLabel()}</kbd>
      </button>
    {/snippet}
    {#snippet end()}
      <Freshness {freshness} />
      {#if runsSummary}
        <ShellActivity summary={runsSummary} unchecked={pulse.unchecked} insights={hrefs.insights}
          creditsLabel={`${formatCreditsCompact(runsSummary.credits)} AI credits this week`} onAttention={openNeedsYou} />
      {/if}
      <AccountMenu {me} {copilot} {deviceLabel} onSignOut={signOut} />
    {/snippet}
  </TopBar>
  {#if guide}
    <div class="guide sheet" role="status">
      <strong>Go to a page</strong>
      {#each Object.entries(goTargets) as [code, rail]}
        <span><kbd>{singleKeyLabel(code.slice(3), guide.mode)}</kbd> {railEntries.find((item) => item.id === rail)?.label}</span>
      {/each}
    </div>
  {/if}
  <ConfirmDialog controller={confirmation} />
  {#if Palette}<Palette bind:open={paletteOpen} {commands} onRun={runCommand} />{/if}
  {#if Shortcuts}<Shortcuts bind:open={shortcutsOpen} route={me ? route : undefined} hash={navigation.url.hash} />{/if}
  <main id="workspace" tabindex="-1" bind:this={main}>
    <ShellBanners {pulse} {stageLabel} refresh={loadSession} reload={navigation.reload} pendingReasons={navigation.pendingReasons}
      bind:review busy={!!confirmation.active} />
    {#if loadingView}<div class="sheet state-panel" aria-busy="true" role="status">Loading view…</div>
    {:else if viewFailed}<div class="sheet state-panel" role="alert">This view could not load. <button type="button" onclick={() => retryView++}>Retry</button></div>{/if}
    {#if signOutError}
      <p class="notice" role="alert">Sign out didn't go through. Try again.</p>
    {/if}
    {#if unknownRepository}
      <p class="notice" role="status">That link's repository isn't one of your connections, so all repositories are shown.</p>
    {/if}
    {#if route.scoped && accessExpired}
      <p class="notice" role="alert">Access checks stopped. Sign in again in <a href="/settings">Settings</a>.</p>
    {:else if route.scoped && scope === null && accessBatch.length}
      <div class="notice access-report" data-numeric>
        <span role="status">Access checks: {completed} of {accessBatch.length} complete. {confirmed.length} checked, {unconfirmed.length} unconfirmed.</span>
        {#each confirmed as item (item)}
          <span>{item.target?.name}: access checked.</span>
        {/each}
        {#each unconfirmed as item (item)}
          {#if item.target?.access !== 'unchecked'}
            <span role="status">{item.target ? `${item.target.name}: access couldn't be confirmed.` : 'A connection changed.'} Review it in <a href="/settings">Settings</a>.</span>
          {/if}
        {/each}
        {#if completed === accessBatch.length}
          <button class="quiet-action" type="button" onclick={() => { accessBatch = []; }}>Dismiss access results</button>
        {/if}
      </div>
    {/if}
    {#key pageKey}
      <ErrorBoundary label={route.title}>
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
      </ErrorBoundary>
    {/key}
  </main>
  <ToastHost {toasts} />
  <TooltipHost />
</div>

<style>
  .shell { display: grid; grid-template: auto 1fr / 208px minmax(0, 1fr); min-block-size: 100dvh; }
  @media (min-width: 768px) { .shell.collapsed { grid-template-columns: 48px minmax(0, 1fr); } }
  .skip { position: absolute; z-index: 4; inset: var(--space-3) auto auto var(--space-3); padding: var(--space-3) var(--space-5); background: var(--surface); transform: translateY(-200%); }
  .skip:focus { transform: none; }
  .guide {
    position: fixed; z-index: 4; inset-inline: var(--space-3); inset-block-start: var(--space-5);
    margin-inline: auto; max-inline-size: 36rem; padding: var(--space-3); pointer-events: none;
    display: grid; grid-template-columns: repeat(auto-fit, minmax(8rem, 1fr)); gap: var(--space-2);
    font-size: var(--text-label); box-shadow: 0 5px 18px color-mix(in srgb, var(--ink) 20%, transparent);
  }
  .guide strong { grid-column: 1 / -1; }
  main { grid-column: 2; min-inline-size: 0; padding: 13px 17px; }
  main:focus { outline: none; }
  main > .notice { margin-block-end: var(--space-4); border: 1px solid var(--line); border-radius: var(--radius); }
  .access-report {
    display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2) var(--space-4);
    max-block-size: 30dvh; overflow: auto; overflow-wrap: anywhere;
  }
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
  }
</style>
