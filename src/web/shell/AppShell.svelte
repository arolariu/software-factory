<script lang="ts">
  import { onMount, tick, untrack, type Snippet } from 'svelte';
  import type { BuildDto } from '../../shared/core/schemas.js';
  import type { CopilotAccountsDto, CsrfDto, MeDto } from '../../shared/slices/identity/schemas.js';
  import type { ConnectionItemDto } from '../../shared/slices/repositories/schemas.js';
  import { formatCreditsCompact, isRunTerminal, stageLabel } from '../slices/runs/control-room-client.js';
  import { checkNotice } from '../slices/updates/model.js';
  import UpdateBanner from '../slices/updates/UpdateBanner.svelte';
  import {
    SCOPE_STORAGE_KEY,
    SUMMARY_POLL_MS,
    WIDE_SHELL_MEDIA_QUERY,
  } from './constants.js';
  import { createDrafts, provideShell, type AccessProgress, type PortalEntry } from './context.js';
  import { createDesktop, fileManager, revealInFiles } from './desktop.js';
  import { createConfirmController } from './feedback/confirm.svelte.js';
  import ConfirmDialog from './feedback/ConfirmDialog.svelte';
  import ToastHost from './feedback/ToastHost.svelte';
  import { createToastQueue } from './feedback/toasts.svelte.js';
  import { accessProblem, readCopilotCatalog, readPortal, requestVersion } from './http/client.js';
  import { resolveRead, type Outcome } from './http/pending.js';
  import type { RegisterId, RegisterPage } from './http/register-read.svelte.js';
  import { retireReads, supersedeGet } from './http/shared-get.js';
  import type { SessionReads } from './session.js';
  import AccountMenu from './layout/AccountMenu.svelte';
  import type { Freshness as FreshnessState } from './layout/freshness.js';
  import Freshness from './layout/Freshness.svelte';
  import Rail, { type RailBadge } from './layout/Rail.svelte';
  import type { CopilotCredits } from './layout/rail-credits.js';
  import ScopePicker from './layout/ScopePicker.svelte';
  import TopBar from './layout/TopBar.svelte';
  import {
    canCheckAccess, currentAccessTarget, reconcileConnections, requestAccessCheck, startAccessChecks, type ConnectionSnapshot,
  } from './routing/access.js';
  import { buildCommands, type Command } from './routing/commands.js';
  import { createNavigation, restoreScroll, type PortalRouter } from './routing/navigation.svelte.js';
  import { railEntries, railHref, repositoryHref, settingsSection, type RailId } from './routing/routes.js';
  import { canonicalUrl, requestedScope, resolveScope, sameConnectionBinding } from './routing/scope.js';
  import { trackAction } from './telemetry/actions.js';
  import { tracedFetch } from './telemetry/fetch.js';
  import { icons } from './ui/icons.js';
  import { tooltip } from './ui/tooltip.svelte.js';
  import TooltipHost from './ui/TooltipHost.svelte';
  import { createShellPulse } from './shell-pulse.svelte.js';
  import DesktopControls from './layout/DesktopControls.svelte';
  import ShellActivity from './layout/ShellActivity.svelte';
  import ShellBanners, { type ReloadWork } from './layout/ShellBanners.svelte';
  import ErrorBoundary from './ui/ErrorBoundary.svelte';
  import { createKeyReader, goTargets, isEditable, paletteShortcutLabel, sequenceTimeout, shortcutLabel, singleKeyLabel } from './ui/keys.js';
  import { preferences, shortcuts } from './ui/preferences.svelte.js';
  import '../portal.css';

  const { router, children, session, invalidate }: {
    router: PortalRouter; children: Snippet; session: SessionReads; invalidate: (key: `factory:${string}`) => Promise<void>;
  } = $props();
  const confirmation = createConfirmController();
  let review = $state.raw<ReloadWork | null>(null);
  const ask: typeof confirmation.ask = (request) => review ? Promise.resolve(false) : confirmation.ask(request);
  const navigation = createNavigation(untrack(() => router), (reasons) => ask({
    title: 'Discard unsaved changes?', message: 'Leaving will discard these changes.',
    detail: [...new Set(reasons)].join('\n'), tone: 'danger', cancelLabel: 'Keep editing', confirmLabel: 'Discard changes',
  }), () => drafts.queues, () => drafts.areas().length > 0);
  const toasts = createToastQueue();
  const pulse = createShellPulse(isRunTerminal);
  const desktop = createDesktop();
  let controls = $state<ReturnType<typeof DesktopControls>>();
  let banners = $state<ReturnType<typeof ShellBanners>>();
  let updates = $state<ReturnType<typeof UpdateBanner>>();
  let FindBar = $state<typeof import('./feedback/FindBar.svelte').default | null>(null);
  let findBar = $state<ReturnType<typeof import('./feedback/FindBar.svelte').default>>();
  const route = $derived(router.route);
  const address = $derived(navigation.url.href);
  let workspaceVersion = $state(0);
  // Null until /api/connections answers with them; it stays null when signed out or when the read fails.
  let connectionSnapshot = $state.raw<ConnectionSnapshot | null>(null);
  let connectionsFailed = $state(false);
  const connections = $derived(connectionSnapshot?.items ?? null);
  let remembered = $state(sessionStorage.getItem(SCOPE_STORAGE_KEY));
  // The scope this history entry showed, so Back and Forward bring it back; undefined when the shell hasn't recorded one on it.
  const entry = $derived<PortalEntry>(navigation.state ?? {});
  const recorded = $derived(typeof entry.scope === 'string' || entry.scope === null ? entry.scope : undefined);
  const resolved = $derived(resolveScope({
    requested: requestedScope(navigation.url), stored: recorded === undefined ? remembered : recorded, connections,
  }));
  const scope = $derived(resolved.repoId);
  const scopeName = $derived(connections?.find((connection) => connection.repoId === scope)?.name ?? null);
  const hrefs = $derived(Object.fromEntries(railEntries.map(({ id }) => [id, railHref(id, { scope })])) as Record<RailId, string>);
  let build = $state<BuildDto | null>(null);
  let me = $state<MeDto | null>(null);
  let deviceLabel = $state('');
  let drafts = createDrafts(() => !!me);
  const bookmark = $derived(entry.queue && drafts.queues.has(`queue:${entry.queue}`) ? entry.queue : '');
  const pageKey = $derived(`${route.page}:${route.runId ?? ''}:${bookmark}:${workspaceVersion}:${navigation.reentry}`);
  // A live editor can load before the owner is known. It cannot park work yet.
  navigation.guardLeave(() => !me && drafts.hasLiveEdits());
  // In the app, sign-in replaces this page, and an expired session then retires parked drafts. The text is only here.
  navigation.guardLeave(() => desktop.platform !== null && !!pulse.authRescue?.unsavedText);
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

  function retireLostConnections(next: readonly ConnectionItemDto[]) {
    const lost = connections?.filter((previous) => previous.access === 'checked' &&
      !next.some((item) => sameConnectionBinding(item, previous) && item.access === 'checked'));
    if (!lost?.length) return;
    review = null;
    pulse.recordPulse(null);
    pulse.dismissAuthRescue();
    for (const connection of lost) drafts.retireConnection(connection.id);
    if ((route.scoped && (scope === null || lost.some((item) => item.repoId === scope))) ||
        route.page === 'run-detail' || route.page === 'brainstorm-detail' || route.page === 'jobs') {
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
  let accessVersion = $state(0);
  let checking = $state<ReadonlySet<string>>(new Set());
  type AccessEntry = { target: ConnectionItemDto | undefined; state: AccessProgress['state'] };
  let accessBatch = $state<AccessEntry[]>([]);
  let accessExpired = $state(false);
  const accessProgress = $derived(accessBatch.flatMap(({ target, state }) => target ? [{ id: target.id, state }] : []));
  const confirmed = $derived(accessBatch.filter((item) => item.state === 'checked'));
  const unconfirmed = $derived(accessBatch.filter((item) => item.state === 'unconfirmed'));
  const completed = $derived(confirmed.length + unconfirmed.length);
  let freshness = $state<FreshnessState | null>(null);
  const commands = $derived(buildCommands({ hrefs, connections, scope, mode: shortcuts.mode, activeRuns: pulse.activeRuns,
    nextDecision: pulse.needsYouQueue.find((item) => item.decisionLabel), railCollapsed: preferences.railCollapsed,
    platform: desktop.platform, updates: !!me }));
  const toggleRail = () => preferences.setRailCollapsed(!preferences.railCollapsed);
  const summary = $derived.by(() => {
    if (connections === null) return null;
    const repos = connections.length === 1 ? '1 repository' : `${connections.length} repositories`;
    if (copilot === null) return repos;
    const accounts = copilot.items.length === 1 ? '1 Copilot account' : `${copilot.items.length} Copilot accounts`;
    return `${repos} · ${accounts}`;
  });
  const badges = $derived.by<Partial<Record<RailId, RailBadge>>>(() => {
    const next = connections?.length ? { ...catalogs } : {};
    if (runsSummary && runsSummary.needsYouRuns > 0) {
      next.runs = {
        text: `${pulse.unchecked > 0 ? '≥ ' : ''}${runsSummary.needsYouRuns}`,
        label: 'needing you',
        tone: runsSummary.needsYouHasDecision ? 'decision' : 'action',
      };
    } else if (runsSummary && runsSummary.runsInFlight > 0) {
      next.runs = { text: String(runsSummary.runsInFlight), label: 'in flight', tone: 'muted' };
    }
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
    else pulse.recordPulse(null);
  }

  async function loadCredits(accounts: CopilotAccountsDto) {
    const account = accounts.items.find((item) => item.id === accounts.defaultAccountId) ?? accounts.items[0];
    const ticket = creditLoads.next();
    credits = null;
    creditsLoading = !!account && account.state !== 'needs_auth';
    if (shellController.signal.aborted || !account || account.state === 'needs_auth') return;
    try {
      const { signal } = sessionController;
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

  async function loadCatalog(id: RegisterId, signal: AbortSignal) {
    const url = `/api/settings/${id}${id === 'agents' ? '' : '?archived=false'}`;
    const result = await resolveRead((s) => readPortal<RegisterPage>(url, s), signal);
    if (!signal.aborted) reportCatalog(id, result);
  }

  function reportCatalog(id: RegisterId, result: Outcome<RegisterPage>) {
    delete catalogs[id];
    if (!result.ok || !Array.isArray(result.value.items)) {
      if (result.ok || !accessProblem(result.error)) {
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
    if (shellController.signal.aborted) return;
    retireReads();
    sessionController.abort();
    return invalidate('factory:session');
  }

  function bindSession(reads: SessionReads) {
    sessionController.abort();
    sessionController = new AbortController();
    connectionsFailed = false;
    const { signal } = sessionController;
    checking = new Set();
    accessBatch = [];
    accessExpired = false;
    catalogs = {};
    const accountTicket = creditLoads.next();
    credits = null;
    creditsLoading = true;
    void reads.build.result.then((result) => {
      if (signal.aborted) return;
      if (!result.ok) { void pulse.checkHealth(); return; }
      build = result.value;
      pulse.recordInitialBuild(result.value.revision);
    });
    void reads.owner.result.then((result) => {
      if (signal.aborted) return;
      if (!result.ok) {
        toasts.push({ tone: 'error', message: 'Could not refresh your account. Try again.' });
        return;
      }
      if (me && me.user.id !== result.value?.user.id) retireDrafts();
      me = result.value;
    });
    void reads.accounts.result.then((result) => {
      if (signal.aborted || !creditLoads.current(accountTicket)) return;
      copilot = result.ok && Array.isArray(result.value?.items) ? result.value : null;
      if (copilot) void loadCredits(copilot);
      else creditsLoading = false;
    });
    const atStart = connectionSnapshot;
    // A new queue can open and check access while a session refresh is still
    // pending. Do not make it wait for that older connection snapshot.
    if (atStart) supersedeGet('/api/connections');
    void reads.connections.result.then((result) => {
      if (signal.aborted) return;
      if (!result.ok || !Array.isArray(result.value?.items)) {
        connectionsFailed = true;
        if (!result.ok && accessProblem(result.error) === 'AUTH_REQUIRED') {
          if (connections) retireDrafts();
          connectionSnapshot = null;
          pulse.clearSession();
          stopAccessChecks?.();
          stopAccessChecks = null;
        } else {
          toasts.push({ tone: 'error', message: 'Could not refresh repositories. Try again.' });
        }
        return;
      }
      applyConnections(atStart, result.value.items, true);
      if (connections?.length) {
        for (const id of ['agents', 'plugins', 'skills', 'mcp-servers'] as const) {
          if (route.page !== id) void loadCatalog(id, signal);
        }
      }
      stopAccessChecks ??= startAccessChecks(() => performCheckAccess(null));
    });
  }

  $effect(() => {
    const reads = session;
    untrack(() => bindSession(reads));
    return reads.cancel;
  });

  provideShell({
    desktop,
    pulse,
    reportDeviceLabel(label) { deviceLabel = label; },
    get drafts() { return drafts; },
    guardLeave: navigation.guardLeave,
    get url() { return navigation.url; },
    get entry() { return entry; },
    get connectionsCount() { return connections?.length ?? null; },
    get connections() { return connections; },
    get connectionsFailed() { return connectionsFailed; },
    get copilotCount() { return copilot?.items.length ?? null; },
    signOut: () => signOut('Management'),
    sessionExpired: clearSession,
    invalidate: (key) => invalidate(key),
    replaceView(href) { void navigation.go(href, { replace: true, remount: false, shallow: true, state: entry }); },
    get scope() { return scope; },
    get scopeName() { return scopeName; },
    setScope,
    reportCatalog,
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

  function applyConnections(atStart: ConnectionSnapshot | null, returned: readonly ConnectionItemDto[], refreshSummary = false) {
    const next = reconcileConnections(atStart, connectionSnapshot, returned);
    retireLostConnections(next.items);
    for (const item of accessBatch) {
      if (!item.target) continue;
      item.target = currentAccessTarget(item.target, next.items);
      if (item.target?.state === 'connected' && item.target.access === 'checked') item.state = 'checked';
      else if (!canCheckAccess(item.target) || item.state === 'checked') item.state = 'unconfirmed';
    }
    connectionSnapshot = next;
    if (next.accessChanged) {
      supersedeGet('/api/connections');
      accessVersion += 1;
    }
    if (next.accessChanged || refreshSummary) loadShellSummary();
  }

  async function performCheckAccess(connectionId: string | null, entry?: AccessEntry, reason?: 'expired'): Promise<void> {
    const { signal } = sessionController;
    const owner = drafts;
    const atStart = connectionSnapshot;
    const target = entry ? entry.target : connectionId === null ? undefined : atStart?.byId.get(connectionId)?.repo;
    const currentSession = () => !signal.aborted && drafts === owner && !accessExpired;
    const eligible = () => currentSession() && (!entry || (accessBatch.includes(entry) && entry.state === 'checking')) &&
      (connectionId === null || !!target && !!connections && canCheckAccess(currentAccessTarget(target, connections), reason));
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

  async function checkAccess(connectionId: string, reason?: 'expired'): Promise<void> {
    await trackAction('ui.action.work.access_check', { 'ui.component': 'AppShell', 'connection.id': connectionId }, () =>
      performCheckAccess(connectionId, undefined, reason),
    );
  }

  function clearSession() {
    retireReads();
    session.cancel();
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
      clearSession();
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
    const { scoped } = route;
    const allowed = !scoped || repoId === scope || navigation.confirmLeave();
    if (allowed !== true && !await allowed) return;
    unknownRepository = false;
    remember(repoId);
    const entry = { scope: repoId };
    const canonical = scoped ? canonicalUrl(navigation.url, route, repoId) : null;
    if (canonical) navigation.go(canonical.href, { remount: false, state: entry });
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

  function runCommand(command: Command): void | Promise<void> {
    switch (command.action.kind) {
      case 'navigate': navigation.go(command.action.href); break;
      case 'scope': applyScope(command.action.repoId); break;
      case 'check-access': return performCheckAccess(command.action.connectionId);
      case 'shortcuts': shortcutsOpen = true; break;
      case 'toggle-rail': toggleRail(); break;
      case 'check-updates': return checkForUpdates();
      case 'desktop': controls?.run(command.action.command); break;
    }
  }

  async function checkForUpdates() {
    try {
      toasts.push(checkNotice(await updates!.check()));
    } catch {
      toasts.push({ tone: 'error', message: 'Could not check for updates. Try again later.' });
    }
  }

  async function find() {
    // The palette may still be closing. Nothing outside an open dialog can be used.
    await tick();
    if (document.querySelector('dialog:modal')) return;
    if (findBar) findBar.focus();
    else FindBar = (await import('./feedback/FindBar.svelte')).default;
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

  let loadingView = $state(false);
  $effect(() => {
    loadingView = false;
    if (!router.loading) return;
    const delay = setTimeout(() => { loadingView = true; }, 150);
    return () => clearTimeout(delay);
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
    // A shallow goto during a Kit transition would supersede its commit and discard callbacks.
    if (navigation.loading) return;
    const state: PortalEntry = {};
    if (recorded !== undefined) state.scope = recorded;
    let canonical: URL | null = null;
    if (connections !== null) {
      const { repoId, unknown } = resolved;
      if (unknown) unknownRepository = true;
      if (repoId !== remembered) remember(repoId);
      state.scope = repoId;
      canonical = canonicalUrl(navigation.url, route, repoId);
    }
    // Report rows can be interactive before the repository picker has loaded.
    if (route.scoped) state.queue = entry.queue ?? crypto.randomUUID();
    if (canonical || recorded !== state.scope || entry.queue !== state.queue) {
      void navigation.go(canonical?.href ?? navigation.url.href, { replace: true, remount: false, shallow: true, state });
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
    const summaryTimer = setInterval(() => {
      if (connections?.length && !pulse.offline) void pulse.loadSummary(sessionController.signal, true);
    }, SUMMARY_POLL_MS);
    const stopListening = desktop.listen({
      open: (href) => {
        // The page would come up behind them. An open question counts as refused.
        paletteOpen = shortcutsOpen = scopeOpen = false;
        review = null;
        confirmation.resolve(false);
        void navigation.go(href);
      },
      command: (name) => controls?.run(name),
      saved: ({ id, name, folder }) => {
        const files = fileManager[desktop.platform!];
        toasts.push({
          tone: 'success', message: `${name} saved to ${folder}`,
          action: { label: `Show in ${files}`, onAction: () => {
            revealInFiles({ target: 'saved', id }, AbortSignal.timeout(30_000))
              .catch(() => { toasts.push({ tone: 'error', message: `Could not show ${name} in ${files}.` }); });
          } },
        });
      },
      saveFailed: (name) => { toasts.push({ tone: 'error', message: `${name} could not be saved.` }); },
      server: () => { void pulse.checkHealth(); },
    });
    const stopAnswering = desktop.answerDrafts(() => drafts.areas().length > 0 || navigation.pendingReasons().length > 0);
    return () => {
      stopListening();
      stopAnswering();
      clearInterval(summaryTimer);
      pulse.dispose();
      wide.removeEventListener('change', syncWide);
      stopAccessChecks?.();
      stopAccessChecks = null;
      confirmation.dispose();
      sessionController.abort();
      shellController.abort();
      retireReads();
      navigation.dispose();
      toasts.dispose();
    };
  });
</script>

<svelte:window onpopstate={() => { unknownRepository = false; }} onkeydown={onWindowKeydown}
  onhashchange={() => { if (route.page === 'settings' && settingsSection(location.hash) === 'shortcuts') shortcutsOpen = true; }} />
<svelte:document onfocusin={followFocus} />

<div class="shell" class:collapsed={preferences.railCollapsed} data-density={preferences.listDensity}>
  <a class="skip" href="#workspace">Skip to workspace</a>
  <Rail {route} {hrefs} {build} {summary} {badges} {credits} {creditsLoading} open={railOpen} onClose={closeRail}
    collapsed={preferences.railCollapsed} onToggleCollapse={toggleRail}
    onShortcuts={() => { if (railOpen) closeRail(); shortcutsOpen = true; }} />
  <TopBar {railOpen} bind:menu onMenu={() => { railOpen = !railOpen; }}>
    {#snippet start()}
      {#if desktop.platform}
        <DesktopControls bind:this={controls} platform={desktop.platform} {toasts} onReload={() => banners?.requestReload()} onFind={() => void find()} />
      {/if}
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
          creditsLabel={`${formatCreditsCompact(runsSummary.credits)} AI credits`} onAttention={openNeedsYou} />
      {/if}
      <AccountMenu {me} {copilot} {deviceLabel} desktop={desktop.platform !== null} onSignOut={signOut} />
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
  {#if FindBar}<FindBar bind:this={findBar} root={() => main} onClose={() => { FindBar = null; }} />{/if}
  {#if Shortcuts}<Shortcuts bind:open={shortcutsOpen} route={me ? route : undefined} hash={navigation.url.hash} />{/if}
  <main id="workspace" tabindex="-1" bind:this={main}>
    {#if me}<UpdateBanner bind:this={updates} desktop={desktop.platform !== null} />{/if}
    <ShellBanners bind:this={banners} {pulse} {stageLabel} refresh={loadSession} reload={navigation.reload} pendingReasons={navigation.pendingReasons}
      bind:review busy={!!confirmation.active} />
    <div class="loading" aria-live="polite">{#if loadingView}<div class="sheet">Loading view…</div>{/if}</div>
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
            <span role="status">{item.target ? `${item.target.name}: access couldn't be confirmed.` : 'A connection changed.'} Review it in <a href={item.target ? repositoryHref(item.target.id) : '/repositories'}>Repositories</a>.</span>
          {/if}
        {/each}
        {#if completed === accessBatch.length}
          <button class="quiet-action" type="button" onclick={() => { accessBatch = []; }}>Dismiss access results</button>
        {/if}
      </div>
    {/if}
    {#key pageKey}
      <ErrorBoundary label={route.title}>
        {@render children()}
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
  /* Takes no space: the current page's scroll position is saved while this shows. Sits above the Insights filter bar (15). */
  .loading { position: sticky; z-index: 16; inset-block-start: var(--space-5); pointer-events: none; }
  .loading > div {
    position: absolute; inset-inline: 0; margin-inline: auto; inline-size: max-content; padding: var(--space-2) var(--space-4);
    box-shadow: 0 5px 18px color-mix(in srgb, var(--ink) 20%, transparent);
  }
  /* Pages stack in here, so nothing on one can cover the phone menu. */
  main { grid-column: 2; min-inline-size: 0; padding: 13px 17px; isolation: isolate; }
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
