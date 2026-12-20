import { mount, unmount } from 'svelte';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import type {
  ByocSettingsDto,
  FlowStart,
  GatewayStatusDto,
  RunnersResponseDto,
  RunnerSummaryDto,
} from '../../../shared/slices/runners/schemas.js';
import { shellContext } from '../../shell/context.js';
import type { BrowserIngestRecord, TelemetryConfigResponse } from '../../../shared/core/telemetry-schemas.js';
import { getBrowserTelemetry, initBrowserTelemetry } from '../../shell/telemetry/bootstrap/bootstrap.js';
import '../../portal.css';
import RunnersPage from './RunnersPage.svelte';
import { readRunners } from './api.js';
import { runnerReadiness } from './model.js';

const RUNNER_1 = '11111111-1111-4111-8111-111111111111';
const RUNNER_2 = '22222222-2222-4222-8222-222222222222';
const RUNNER_3 = '33333333-3333-4333-8333-333333333333';
const RUNNER_4 = '44444444-4444-4444-8444-444444444444';
const PAIRING_1 = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PAIRING_2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const FLOW_1 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const FLOW_2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const readyGateway: GatewayStatusDto = {
  state: 'ready',
  reason: null,
  endpointId: 'ab12cd34ef56gh78ij90',
  directAddresses: ['127.0.0.1:41234'],
  relayUrl: null,
};

const defaultSettings: ByocSettingsDto = {
  version: 1,
  relayMode: 'none',
  relayUrl: null,
  accountSessionLimit: 3,
};

function makeRunner(overrides: Partial<RunnerSummaryDto> = {}): RunnerSummaryDto {
  return {
    id: RUNNER_1,
    name: 'build-box-1',
    publicKey: 'pk-1',
    platform: 'windows',
    arch: 'x64',
    version: '0.1.0',
    state: 'paired',
    isDefault: true,
    online: true,
    linkPath: 'direct',
    capacity: 4,
    runningSessions: 1,
    parkedSessions: 2,
    copilotGrantState: 'active',
    activeCopilotFlow: null,
    lastHeartbeatAt: Date.now() - 30_000,
    createdAt: Date.now() - 3_600_000,
    ...overrides,
  };
}

function makePayload(overrides: Partial<RunnersResponseDto> = {}): RunnersResponseDto {
  return {
    gateway: readyGateway,
    settings: defaultSettings,
    runners: [],
    ...overrides,
  };
}

let target: HTMLDivElement;
let app: ReturnType<typeof mount> | undefined;
let showToast: ReturnType<typeof vi.fn<(message: string, activate?: () => void) => void>>;
let refreshSession: ReturnType<typeof vi.fn<() => void>>;
let refreshSummary: ReturnType<typeof vi.fn<() => void>>;
let consoleErrors: unknown[];
let unhandledRejections: unknown[];
const onUnhandled = (event: PromiseRejectionEvent) => {
  unhandledRejections.push(event.reason);
};

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
  showToast = vi.fn();
  refreshSession = vi.fn();
  refreshSummary = vi.fn();
  consoleErrors = [];
  unhandledRejections = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
    consoleErrors.push(args);
  });
  addEventListener('unhandledrejection', onUnhandled);
});

afterEach(async () => {
  if (app) await unmount(app);
  app = undefined;
  removeEventListener('unhandledrejection', onUnhandled);
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  target.remove();
  expect(consoleErrors).toEqual([]);
  expect(unhandledRejections).toEqual([]);
});

function mountPage() {
  let unsafe: () => boolean | string = () => false;
  app = mount(RunnersPage, {
    target,
    props: { read: readRunners },
    context: shellContext({
      showToast, refreshSession, refreshSummary,
      guardLeave: (check) => { unsafe = check; return () => { unsafe = () => false; }; },
    }),
  });
  return () => unsafe();
}

describe('RunnersPage', () => {
  it('reads past a pre-rename runner poll still in use by the rail', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const poll = Promise.withResolvers<Response>();
    const original = makeRunner();
    let current = original;
    let reads = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (url === '/api/runners') {
        if (++reads === 2) return poll.promise;
        return Response.json(makePayload({ runners: [current] }));
      }
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'fixture' });
      if (url === `/api/runners/${RUNNER_1}` && init?.method === 'PATCH') {
        current = makeRunner({ name: 'new-name' });
        return Response.json(current);
      }
      throw new Error('Unexpected runner request');
    });
    mountPage();
    await expect.element(page.getByText(original.name, { exact: true })).toBeVisible();
    const rail = readRunners(new AbortController().signal);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toBe(2);
    await page.getByRole('button', { name: 'Rename', exact: true }).click();
    await page.getByLabelText('New runner name').fill('new-name');
    await page.getByRole('button', { name: 'Save name' }).click();
    await vi.waitFor(() => expect(reads).toBe(3));
    const renamed = page.getByText('new-name', { exact: true });
    await expect.element(renamed).toBeVisible();
    poll.resolve(Response.json(makePayload({ runners: [original] })));
    await rail;
    await expect.element(renamed).toBeVisible();
  });

  it('does not overlap a slow list poll or overwrite a relay edit made during it', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const refresh = Promise.withResolvers<Response>();
    let reads = 0;
    let approvalPosts = 0;
    vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') approvalPosts++;
      if (url !== '/api/runners') return new Response(null, { status: 404 });
      return ++reads === 1 ? Response.json(makePayload()) : refresh.promise;
    });
    mountPage();
    const input = page.getByLabelText('Account session limit');
    await expect.element(input).toHaveValue(3);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(reads).toBe(2);
    await input.fill('9');
    await vi.advanceTimersByTimeAsync(10_000);
    refresh.resolve(Response.json(makePayload({
      settings: { ...defaultSettings, version: 2, accountSessionLimit: 6 }, runners: [makeRunner()],
    })));
    await expect.element(page.getByText('build-box-1', { exact: true })).toBeVisible();
    await expect.element(input).toHaveValue(9);
    expect(reads).toBe(2);
    expect(approvalPosts).toBe(0);
    await unmount(app!);
    app = undefined;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(reads).toBe(2);
  });

  it('separates connectivity, missing approval, engine health and full capacity from admission', () => {
    const assess = (change: Partial<RunnerSummaryDto>) => runnerReadiness(makeRunner(change)).label;
    expect(assess({ online: false })).toBe('Offline');
    expect(assess({ copilotGrantState: null })).toBe('Approval needed');
    expect(assess({ copilotGrantState: 'needs_reauth' })).toBe('Approval expired');
    expect(assess({})).toBe('Engine not reported');
    expect(assess({ engineAvailable: false })).toBe('Engine unavailable');
    expect(assess({ engineAvailable: true, linkPath: null })).toBe('Link not reported');
    expect(assess({ engineAvailable: true, runningSessions: 4 })).toBe('Busy');
  });

  it('removes expired approval controls and ignores a late clipboard result', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    const pending = Promise.withResolvers<void>();
    const copy = vi.fn().mockReturnValue(pending.promise);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: copy }, configurable: true });
    const activeCopilotFlow: FlowStart = { flowId: FLOW_1, expiresAt: Date.now() + 1_500,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'FLOW-AAAA' } };
    vi.stubGlobal('fetch', async () => Response.json(makePayload({
      runners: [makeRunner({ state: 'needs_copilot', copilotGrantState: null, activeCopilotFlow })],
    })));
    try {
      mountPage();
      const button = page.getByRole('button', { name: 'Copy runner code' });
      await button.click();
      await vi.advanceTimersByTimeAsync(2_000);
      pending.resolve();
      await expect.element(button).not.toBeInTheDocument();
      expect(target.querySelector('.device-code')).toBeNull();
      await expect.element(page.getByRole('button', { name: 'Approve Copilot' })).toBeVisible();
      expect(showToast).not.toHaveBeenCalled();
    } finally { Reflect.deleteProperty(navigator, 'clipboard'); }
  });

  it('selects a runner code for manual copy on failure and drops the fallback when the runner disappears', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const flow: FlowStart = { flowId: FLOW_1, expiresAt: Date.now() + 60_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'FLOW-AAAA' } };
    const runner = makeRunner({ state: 'needs_copilot', linkPath: null, copilotGrantState: null, activeCopilotFlow: flow });
    let listed = true;
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: async () => { throw new Error('Copy denied'); } }, configurable: true });
    vi.stubGlobal('fetch', async (url: string) => url === '/api/runners'
      ? Response.json(makePayload({ runners: listed ? [runner] : [] })) : Response.json({ state: 'pending' }));
    try {
      mountPage();
      await page.getByRole('button', { name: 'Copy runner code' }).click();
      const manual = page.getByText(/Select the runner code/);
      await expect.element(manual).toBeVisible();
      expect(window.getSelection()?.containsNode(target.querySelector('.device-code')!, true)).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      await expect.element(manual).toBeVisible();
      listed = false;
      await vi.advanceTimersByTimeAsync(10_000);
      await expect.element(manual).not.toBeInTheDocument();
      expect(target.querySelector('.device-code')).toBeNull();
      expect(showToast).not.toHaveBeenCalled();
    } finally { Reflect.deleteProperty(navigator, 'clipboard'); }
  });

  it('shows a reachable recovery when the gateway is missing', async () => {
    vi.stubGlobal('fetch', async () => Response.json(makePayload({
      gateway: { state: 'unavailable', reason: 'GATEWAY_BINARY_MISSING', endpointId: null, directAddresses: [], relayUrl: null },
    })));
    mountPage();
    await expect.element(page.getByText('FACTORY_GATEWAY_BIN', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Add runner', exact: true })).toBeDisabled();
    expect(target.textContent).not.toMatch(/GATEWAY_BINARY_MISSING|click Add runner/i);
    await expect.element(page.getByRole('button', { name: 'Check gateway' })).toBeEnabled();
    const input = page.getByLabelText('Account session limit').element() as HTMLInputElement;
    expect([input.min, input.max]).toEqual(['1', '64']);
  });

  it('keeps relay edits guarded through a failed gateway check and retry', async () => {
    let payload = makePayload({
      gateway: { state: 'unavailable', reason: null, endpointId: null, directAddresses: [], relayUrl: null },
      runners: [makeRunner()],
    });
    let failed = false;
    vi.stubGlobal('fetch', async () => failed ? new Response(null, { status: 503 }) : Response.json(payload));
    const guarded = mountPage();
    const limit = page.getByLabelText('Account session limit');
    const url = page.getByLabelText('Custom relay URL');
    const save = page.getByRole('button', { name: 'Save', exact: true });
    await page.getByLabelText(/Custom iroh-relay URL/i).click();
    await url.fill('https://relay.example.com');
    await limit.fill('9');
    expect(guarded()).toBe(true);

    failed = true;
    await page.getByRole('button', { name: 'Check gateway' }).click();
    await expect.element(page.getByRole('alert')).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Add runner' })).toBeDisabled();
    await expect.element(page.getByRole('button', { name: 'Unpair' })).not.toBeInTheDocument();
    expect(guarded()).toBe(true);
    await expect.element(url).toHaveValue('https://relay.example.com');
    await expect.element(limit).toHaveValue(9);
    await expect.element(save).toBeDisabled();

    failed = false;
    payload.settings = { ...defaultSettings, version: 2, accountSessionLimit: 6 };
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect.element(page.getByRole('button', { name: 'Unpair' })).toBeVisible();
    await expect.element(url).toHaveValue('https://relay.example.com');
    await expect.element(limit).toHaveValue(9);
    await expect.element(save).toBeEnabled();
    expect(guarded()).toBe(true);
    await page.getByRole('button', { name: 'Revert relay changes' }).click();
    await expect.element(limit).toHaveValue(6);
    expect(guarded()).toBe(false);

    payload = makePayload({ settings: { ...defaultSettings, version: 3, accountSessionLimit: 8 } });
    await page.getByRole('button', { name: 'Check gateway' }).click();
    await expect.element(page.getByRole('button', { name: 'Add runner' })).toBeEnabled();
    await expect.element(limit).toHaveValue(8);
  });

  it('retires relay edits and their saved version when runner access is lost', async () => {
    let read = () => Response.json(makePayload({
      gateway: { state: 'unavailable', reason: null, endpointId: null, directAddresses: [], relayUrl: null },
      settings: { ...defaultSettings, version: 4, accountSessionLimit: 7 },
    }));
    vi.stubGlobal('fetch', async () => read());
    const guarded = mountPage();
    const limit = page.getByLabelText('Account session limit');
    await limit.fill('9');
    read = () => new Response(null, { status: 401 });
    await page.getByRole('button', { name: 'Check gateway' }).click();
    await expect.element(page.getByRole('alert')).toBeVisible();
    await expect.element(limit).not.toBeInTheDocument();
    expect(guarded()).toBe(false);
    read = () => Response.json(makePayload());
    await page.getByRole('button', { name: 'Retry' }).click();
    await expect.element(limit).toHaveValue(3);
  });

  it('shows unavailable gateway precondition banner, disables Add runner, and renders empty state', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/runners') {
        return Response.json(makePayload({
          gateway: { state: 'unavailable', reason: 'factory-gateway binary not found', endpointId: null, directAddresses: [], relayUrl: null },
        }));
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    await expect.element(page.getByRole('heading', { name: 'Runners', level: 1 })).toBeVisible();
    await expect.element(page.getByText('Unavailable', { exact: true })).toBeVisible();
    await expect.element(page.getByText(/factory-gateway binary not found/)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Add runner', exact: true })).toBeDisabled();
    await expect.element(page.getByText(/No runners paired yet/)).toBeVisible();
  });

  it('shows starting gateway state and retries on initial load failure', async () => {
    let calls = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/runners') {
        calls += 1;
        if (calls === 1) {
          return new Response(JSON.stringify({
            type: 'about:blank', title: 'Sign-in required', status: 401, code: 'AUTH_REQUIRED', requestId: 'r1',
          }), { status: 401 });
        }
        return Response.json(makePayload({
          gateway: { state: 'starting', reason: null, endpointId: null, directAddresses: [], relayUrl: null },
        }));
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    await expect.element(page.getByRole('alert')).toHaveTextContent('Sign in from Settings to manage runners.');
    await page.getByRole('button', { name: 'Retry', exact: true }).click();
    await expect.element(page.getByText('Starting', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Add runner', exact: true })).toBeDisabled();
  });

  it('creates a pairing ticket, copies ticket & CLI command, polls waiting -> needs_copilot -> Copilot approval -> paired', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const now = Date.now();
    const ticket = 'sf-pair-1.eyJ2IjoxLCJlIjoiYWIxMiJ9';
    const writeText = vi.fn(async () => {});
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    let pairingPoll = 0;
    let copilotPoll = 0;
    let currentRunners: RunnerSummaryDto[] = [];
    const flow: FlowStart = {
      flowId: FLOW_1,
      expiresAt: now + 600_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'WXYZ-9876' },
    };

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-pair' });
      if (url === '/api/runners') return Response.json(makePayload({ runners: currentRunners }));
      if (url === '/api/runners/pairings' && init?.method === 'POST') {
        return Response.json({ pairingId: PAIRING_1, ticket, expiresAt: now + 582_000 }, { status: 201 });
      }
      if (url === `/api/runners/pairings/${PAIRING_1}` && !init?.method) {
        pairingPoll += 1;
        if (pairingPoll === 1) {
          return Response.json({ pairingId: PAIRING_1, state: 'waiting', expiresAt: now + 580_000, runnerId: null });
        }
        currentRunners = [makeRunner({
          id: RUNNER_2,
          name: 'work-mac',
          platform: 'macos',
          arch: 'arm64',
          state: 'needs_copilot',
          isDefault: false,
          online: true,
          linkPath: 'relay',
          copilotGrantState: null,
        })];
        return Response.json({ pairingId: PAIRING_1, state: 'needs_copilot', expiresAt: now + 578_000, runnerId: RUNNER_2 });
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant` && init?.method === 'POST') {
        return Response.json(flow);
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_1}` && !init?.method) {
        copilotPoll += 1;
        return Response.json({ state: copilotPoll === 1 ? 'pending' : 'ready' });
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_1}/complete` && init?.method === 'POST') {
        const pairedRunner = makeRunner({
          id: RUNNER_2,
          name: 'work-mac',
          platform: 'macos',
          arch: 'arm64',
          state: 'paired',
          isDefault: true,
          online: true,
          linkPath: 'relay',
          copilotGrantState: 'active',
        });
        currentRunners = [pairedRunner];
        return Response.json(pairedRunner);
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    await expect.element(page.getByText('Ready', { exact: true })).toBeVisible();
    await expect.element(page.getByText(/ab12…ij90/)).toBeVisible();

    await page.getByRole('button', { name: 'Add runner', exact: true }).click();
    await expect.element(page.getByText(/Shown once/)).toBeVisible();
    await expect.element(page.getByText(ticket, { exact: true })).toBeVisible();
    await expect.element(page.getByText('Step 1: Pair factory-runner')).toBeVisible();
    await expect.element(page.getByText('Step 2: Authorize Runner Copilot grant')).toBeVisible();
    await expect.element(page.getByRole('tab', { name: 'POSIX (Linux / macOS)' })).toHaveAttribute('aria-selected', 'true');
    const posix = `printf '%s\\n' '${ticket}' | factory-runner pair --ticket-stdin`;
    await expect.element(page.getByText(posix)).toBeVisible();
    await expect.element(page.getByText(/expires in \d{2}:\d{2}/)).toBeVisible();
    await expect.element(page.getByText('Waiting for runner to connect…')).toBeVisible();

    await page.getByRole('button', { name: 'Copy ticket', exact: true }).click();
    expect(writeText).toHaveBeenCalledWith(ticket);
    await page.getByRole('button', { name: 'Copy command', exact: true }).click();
    expect(writeText).toHaveBeenLastCalledWith(posix);
    await page.getByRole('tab', { name: 'PowerShell (Windows)' }).click();
    await page.getByRole('button', { name: 'Copy command' }).click();
    expect(writeText).toHaveBeenLastCalledWith(`'${ticket}' | factory-runner pair --ticket-stdin`);
    await page.getByRole('tab', { name: 'Local UI' }).click();
    await expect.element(page.getByText('factory-runner ui', { exact: true })).toBeVisible();
    await expect.element(page.getByText(/--ticket-stdin/)).not.toBeInTheDocument();
    expect(JSON.stringify([history.state, localStorage, sessionStorage, location.href])).not.toContain(ticket);

    // First pairing poll -> still waiting
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pairingPoll).toBe(1);
    await expect.element(page.getByText('Waiting for runner to connect…')).toBeVisible();

    // Second pairing poll -> needs_copilot -> switches inline to Copilot device-code approval
    await vi.advanceTimersByTimeAsync(2_000);
    await expect.element(page.getByText('WXYZ-9876', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('link', { name: /GitHub/i })).toHaveAttribute('href', 'https://github.com/login/device');

    // First copilot poll -> pending; second -> ready -> completes automatically
    await vi.advanceTimersByTimeAsync(2_000);
    expect(copilotPoll).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);

    await expect.element(page.getByText('Online · relay', { exact: true })).toBeVisible();
    await expect.element(page.getByText('WXYZ-9876', { exact: true })).not.toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith('Copilot approved for runner.');
    expect(refreshSession).toHaveBeenCalled();
  });

  it('restores an existing activeCopilotFlow immediately on mount and completes when ready (Review Focus #5)', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const activeFlow: FlowStart = {
      flowId: FLOW_1,
      expiresAt: Date.now() + 300_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'REST-0R3D' },
    };
    let paired = false;
    let completeCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-restore' });
      if (url === '/api/runners') {
        return Response.json(makePayload({
          runners: [makeRunner({
            id: RUNNER_2,
            name: 'restored-runner',
            state: paired ? 'paired' : 'needs_copilot',
            activeCopilotFlow: paired ? null : activeFlow,
            copilotGrantState: paired ? 'active' : null,
          })],
        }));
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_1}` && !init?.method) {
        return Response.json({ state: 'ready' });
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_1}/complete` && init?.method === 'POST') {
        completeCalls += 1;
        paired = true;
        return Response.json(makeRunner({ id: RUNNER_2, name: 'restored-runner', state: 'paired', activeCopilotFlow: null }));
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    // Immediately displays restored device code without clicking Approve Copilot
    await expect.element(page.getByText('REST-0R3D', { exact: true })).toBeVisible();
    await expect.element(page.getByRole('link', { name: /GitHub/i })).toHaveAttribute('href', 'https://github.com/login/device');

    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(completeCalls).toBe(1));
    await expect.element(page.getByText('REST-0R3D', { exact: true })).not.toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith('Copilot approved for runner.');
  });

  it('cancels an active pairing with DELETE and stops polling, and handles pairing expiry', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const now = Date.now();
    let pollCalls = 0;
    let cancelCalls = 0;
    let mode: 'cancel' | 'expire' = 'cancel';

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-cancel' });
      if (url === '/api/runners') return Response.json(makePayload());
      if (url === '/api/runners/pairings' && init?.method === 'POST') {
        return Response.json({ pairingId: PAIRING_1, ticket: 'sf-pair-1.xyz', expiresAt: now + 60_000 }, { status: 201 });
      }
      if (url === `/api/runners/pairings/${PAIRING_1}` && !init?.method) {
        pollCalls += 1;
        return Response.json({
          pairingId: PAIRING_1,
          state: mode === 'expire' ? 'expired' : 'waiting',
          expiresAt: now + 60_000,
          runnerId: null,
        });
      }
      if (url === `/api/runners/pairings/${PAIRING_1}` && init?.method === 'DELETE') {
        cancelCalls += 1;
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    await page.getByRole('button', { name: 'Add runner', exact: true }).click();
    await expect.element(page.getByText('Waiting for runner to connect…')).toBeVisible();

    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await vi.waitFor(() => expect(cancelCalls).toBe(1));
    await expect.element(page.getByText('Waiting for runner to connect…')).not.toBeInTheDocument();

    const pollsAfterCancel = pollCalls;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(pollCalls).toBe(pollsAfterCancel);

    // Start again and let it expire
    mode = 'expire';
    await page.getByRole('button', { name: 'Add runner', exact: true }).click();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect.element(page.getByText(/pairing ticket expired/i)).toBeVisible();
    const pollsAfterExpire = pollCalls;
    await vi.advanceTimersByTimeAsync(6_000);
    expect(pollCalls).toBe(pollsAfterExpire);
  });

  it('cancels an active Copilot grant flow and handles expired/failed Copilot flows', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const flow: FlowStart = {
      flowId: FLOW_1,
      expiresAt: Date.now() + 300_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'CNCL-1111' },
    };
    let cancelCalls = 0;
    let pollResult: 'pending' | 'failed' = 'pending';

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-c' });
      if (url === '/api/runners') {
        return Response.json(makePayload({
          runners: [makeRunner({ id: RUNNER_2, name: 'needs-auth-box', state: 'needs_copilot', isDefault: false, copilotGrantState: null })],
        }));
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant` && init?.method === 'POST') {
        return Response.json(flow);
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_1}` && !init?.method) {
        return Response.json({ state: pollResult });
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_1}` && init?.method === 'DELETE') {
        cancelCalls += 1;
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    await page.getByRole('button', { name: 'Approve Copilot', exact: true }).click();
    await expect.element(page.getByText('CNCL-1111', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel approval', exact: true }).click();
    await vi.waitFor(() => expect(cancelCalls).toBe(1));
    await expect.element(page.getByText('CNCL-1111', { exact: true })).not.toBeInTheDocument();

    // Start again and simulate failed status
    pollResult = 'failed';
    await page.getByRole('button', { name: 'Approve Copilot', exact: true }).click();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect.element(page.getByRole('alert')).toHaveTextContent('Copilot approval failed. Try again.');
  });

  it('renders all runner statuses and supports Rename, Set default, Unpair confirmation, and Save relay settings', async () => {
    let settings: ByocSettingsDto = { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 };
    let runners: RunnerSummaryDto[] = [
      makeRunner({ id: RUNNER_1, name: 'win-direct', platform: 'windows', arch: 'x64', isDefault: true, online: true, linkPath: 'direct', capacity: 4, runningSessions: 2, parkedSessions: 1 }),
      makeRunner({ id: RUNNER_2, name: 'mac-relay', platform: 'macos', arch: 'arm64', isDefault: false, online: true, linkPath: 'relay', capacity: 2, runningSessions: 0, parkedSessions: 0 }),
      makeRunner({ id: RUNNER_3, name: 'need-cp', platform: 'linux', arch: 'x64', state: 'needs_copilot', isDefault: false, online: false, linkPath: null, copilotGrantState: null }),
      makeRunner({ id: RUNNER_4, name: 'linux-off', platform: 'linux', arch: 'arm64', state: 'paired', isDefault: false, online: false, linkPath: null, lastHeartbeatAt: Date.now() - 7_200_000 }),
    ];
    let failSettingsOnce = true;
    const savedBodies: unknown[] = [];

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-ops' });
      if (url === '/api/runners') {
        return Response.json(makePayload({
          gateway: { ...readyGateway, relayUrl: settings.relayUrl },
          settings,
          runners,
        }));
      }
      if (url === `/api/runners/${RUNNER_2}` && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as { name?: string; isDefault?: boolean };
        runners = runners.map((r) => {
          if (r.id === RUNNER_2) return { ...r, ...body };
          if (body.isDefault) return { ...r, isDefault: false };
          return r;
        });
        return Response.json(runners.find((r) => r.id === RUNNER_2)!);
      }
      if (url === `/api/runners/${RUNNER_4}` && init?.method === 'DELETE') {
        runners = runners.filter((r) => r.id !== RUNNER_4);
        return Response.json({ runnerId: RUNNER_4, state: 'unpaired' });
      }
      if (url === '/api/settings/byoc' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as { version: number; relayMode: ByocSettingsDto['relayMode']; relayUrl?: string | null; accountSessionLimit?: number };
        savedBodies.push(body);
        if (failSettingsOnce) {
          failSettingsOnce = false;
          return new Response(JSON.stringify({
            type: 'about:blank', title: 'Instance settings have changed', status: 409, code: 'SETTINGS_CHANGED', requestId: 'r-set',
          }), { status: 409 });
        }
        settings = {
          version: settings.version + 1,
          relayMode: body.relayMode,
          relayUrl: body.relayMode === 'url' ? (body.relayUrl ?? null) : null,
          accountSessionLimit: body.accountSessionLimit ?? settings.accountSessionLimit,
        };
        return Response.json(settings);
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    await expect.element(page.getByText('Online · direct', { exact: true })).toBeVisible();
    await expect.element(page.getByText('Online · relay', { exact: true })).toBeVisible();
    await expect.element(page.getByText('Needs Copilot', { exact: true })).toBeVisible();
    await expect.element(page.getByText('Offline', { exact: true })).toBeVisible();
    await expect.element(page.getByText('2 / 4 running · 1 parked')).toBeVisible();
    await expect.element(page.getByText(/Windows x64 · 0\.1\.0/)).toBeVisible();
    await expect.element(page.getByText(/macOS arm64 · 0\.1\.0/)).toBeVisible();
    await expect.element(page.getByText(/Linux arm64 · 0\.1\.0/)).toBeVisible();

    // Rename runner 2
    const macRow = target.querySelectorAll('.runner-row')[1]!;
    await page.elementLocator(macRow.querySelector('button[data-action="rename"]')!).click();
    const renameInput = page.getByLabelText('New runner name');
    await userEvent.clear(renameInput);
    await userEvent.type(renameInput, 'mac-studio');
    await page.getByRole('button', { name: 'Save name', exact: true }).click();
    await expect.element(page.getByText('mac-studio', { exact: true })).toBeVisible();

    // Set default on runner 2
    await page.elementLocator(target.querySelectorAll('.runner-row')[1]!.querySelector('button[data-action="set-default"]')!).click();
    await vi.waitFor(() => expect(target.querySelectorAll('.runner-row')[1]!.textContent).toContain('Default'));

    // Unpair runner 4 with inline confirmation
    const offRow = target.querySelectorAll('.runner-row')[3]!;
    await page.elementLocator(offRow.querySelector('button[data-action="unpair"]')!).click();
    await expect.element(page.getByText(/permanently revoked/i)).toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Confirm unpair' })).toHaveClass('danger-solid');
    await page.getByRole('button', { name: 'Keep runner', exact: true }).click();
    await expect.element(page.getByText(/permanently revoked/i)).not.toBeInTheDocument();

    await page.elementLocator(offRow.querySelector('button[data-action="unpair"]')!).click();
    await page.getByRole('button', { name: 'Confirm unpair', exact: true }).click();
    await expect.element(page.getByText('linux-off', { exact: true })).not.toBeInTheDocument();

    // Save relay settings: switch to 'n0' -> first save returns 409 error -> then switch to 'url' and save
    await page.getByLabelText(/n0 public relay/i).click();
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Settings changed elsewhere. Reload and try again.');

    await page.getByLabelText(/Custom iroh-relay URL/i).click();
    const relayInput = page.getByLabelText('Custom relay URL');
    await userEvent.type(relayInput, 'https://relay.example.com');
    const limitInput = page.getByLabelText('Account session limit');
    await userEvent.clear(limitInput);
    await userEvent.type(limitInput, '5');
    await page.getByRole('button', { name: 'Save', exact: true }).click();

    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('BYOC settings saved.'));
    expect(savedBodies[1]).toEqual({
      version: 1,
      relayMode: 'url',
      relayUrl: 'https://relay.example.com',
      accountSessionLimit: 5,
    });
  });

  it('pauses live polling when document.hidden is true and cleans up all timers and fetches on unmount', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });

    let listCalls = 0;
    let lastSignal: AbortSignal | undefined;
    const pending = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      lastSignal = init?.signal ?? undefined;
      if (url === '/api/runners') {
        listCalls += 1;
        if (listCalls === 2) return pending.promise;
        return Response.json(makePayload());
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();
    await vi.waitFor(() => expect(listCalls).toBe(1));

    // Visible: 10s poll fires
    await vi.advanceTimersByTimeAsync(10_000);
    await vi.waitFor(() => expect(listCalls).toBe(2));

    // Hidden: 10s poll skipped
    hidden = true;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(listCalls).toBe(2);

    // Only an in-flight transport is still owned by the page at unmount.
    hidden = false;
    expect(lastSignal?.aborted).toBe(false);
    await unmount(app!);
    app = undefined;
    expect(lastSignal?.aborted).toBe(true);
    pending.resolve(Response.json(makePayload()));
    await vi.advanceTimersByTimeAsync(30_000);
    expect(listCalls).toBe(2);
  });

  it('handles pairing directly to paired, expired pairing dismissal, short endpoint ID, and action error states', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const now = Date.now();
    let hidden = false;
    Object.defineProperty(document, 'hidden', { get: () => hidden, configurable: true });

    let pairingStep = 0;
    let createShouldFail = true;
    let cancelPairingShouldFail = true;
    let copilotStep = 0;
    let runners: RunnerSummaryDto[] = [
      makeRunner({ id: RUNNER_1, name: 'short-box', isDefault: false, state: 'needs_copilot', lastHeartbeatAt: null, copilotGrantState: null }),
    ];
    const flow: FlowStart = {
      flowId: FLOW_1,
      expiresAt: now + 120_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'COMP-2222' },
    };

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-edge' });
      if (url === '/api/runners') {
        return Response.json(makePayload({
          gateway: { state: 'ready', reason: null, endpointId: 'short123', directAddresses: [], relayUrl: 'https://relay.example.com' },
          settings: { version: 2, relayMode: 'url', relayUrl: 'https://relay.example.com', accountSessionLimit: 4 },
          runners,
        }));
      }
      if (url === '/api/runners/pairings' && init?.method === 'POST') {
        if (createShouldFail) {
          createShouldFail = false;
          throw new Error('offline');
        }
        return Response.json({ pairingId: PAIRING_1, ticket: 'sf-pair-1.direct', expiresAt: now + 60_000 }, { status: 201 });
      }
      if (url === `/api/runners/pairings/${PAIRING_1}` && !init?.method) {
        pairingStep += 1;
        if (pairingStep === 1) return Response.json({ pairingId: PAIRING_1, state: 'paired', expiresAt: now + 60_000, runnerId: RUNNER_1 });
        if (pairingStep === 2) return Response.json({ pairingId: PAIRING_1, state: 'expired', expiresAt: now + 60_000, runnerId: null });
        throw new Error('network error');
      }
      if (url === `/api/runners/pairings/${PAIRING_1}` && init?.method === 'DELETE') {
        if (cancelPairingShouldFail) {
          cancelPairingShouldFail = false;
          throw new Error('cancel pairing failed');
        }
        return new Response(null, { status: 204 });
      }
      if (url === `/api/runners/${RUNNER_1}/copilot-grant` && init?.method === 'POST') {
        copilotStep += 1;
        if (copilotStep === 1) {
          return new Response(JSON.stringify({ type: 'about:blank', title: 'Flow active', status: 409, code: 'AUTH_FLOW_ACTIVE', requestId: 'r-f' }), { status: 409 });
        }
        return Response.json(flow);
      }
      if (url === `/api/runners/${RUNNER_1}/copilot-grant/${FLOW_1}` && !init?.method) {
        if (copilotStep === 2) return Response.json({ state: 'complete' });
        throw new Error('poll error');
      }
      if (url === `/api/runners/${RUNNER_1}/copilot-grant/${FLOW_1}` && init?.method === 'DELETE') {
        throw new Error('cancel fail');
      }
      if (url === `/api/runners/${RUNNER_1}` && init?.method === 'PATCH') {
        throw new Error('patch fail');
      }
      if (url === `/api/runners/${RUNNER_1}` && init?.method === 'DELETE') {
        throw new Error('delete fail');
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    // Short endpoint ID and relay URL shown
    await expect.element(page.getByText('Endpoint short123', { exact: true })).toBeVisible();
    await expect.element(page.getByText('Relay https://relay.example.com', { exact: true })).toBeVisible();

    // Switch back to Direct only radio
    await page.getByLabelText(/Direct only/i).click();

    // Create pairing fails once with non-API error -> shows fallback error
    await page.getByRole('button', { name: 'Add runner', exact: true }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Could not create a pairing ticket.');

    // Create pairing succeeds -> hidden tab skips poll -> visible poll returns 'paired'
    await page.getByRole('button', { name: 'Add runner', exact: true }).click();
    hidden = true;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pairingStep).toBe(0);
    hidden = false;
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('Runner paired.'));

    // Expired pairing can be dismissed without DELETE call
    await page.getByRole('button', { name: 'Add runner', exact: true }).click();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect.element(page.getByText('Expired', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.element(page.getByText('Expired', { exact: true })).not.toBeInTheDocument();

    // Pairing poll failure surfaces error, cancel failure surfaces error, then cancel succeeds
    await page.getByRole('button', { name: 'Add runner', exact: true }).click();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect.element(page.getByRole('alert')).toHaveTextContent('Pairing status could not be checked.');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Could not cancel the pairing ticket.');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.element(page.getByText('Waiting for runner to connect…')).not.toBeInTheDocument();

    // Rename cancel + rename error + set-default error + unpair error
    await page.getByRole('button', { name: 'Rename', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.element(page.getByLabelText('New runner name')).not.toBeInTheDocument();

    await page.getByRole('button', { name: 'Rename', exact: true }).click();
    await page.getByRole('button', { name: 'Save name', exact: true }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Could not rename runner.');
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    await page.getByRole('button', { name: 'Set default', exact: true }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Could not set default runner.');

    await page.getByRole('button', { name: 'Unpair', exact: true }).click();
    await page.getByRole('button', { name: 'Confirm unpair', exact: true }).click();
    await expect.element(page.getByRole('alert').first()).toHaveTextContent('Could not unpair runner.');
    await page.getByRole('button', { name: 'Keep runner', exact: true }).click();

    // Copilot grant: start error (409 title), then start -> hidden skip -> complete, then start -> cancel error -> poll error
    await page.getByRole('button', { name: 'Approve Copilot', exact: true }).click();
    await expect.element(page.getByText('Flow active', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Approve Copilot', exact: true }).click();
    await expect.element(page.getByText('COMP-2222', { exact: true })).toBeVisible();
    hidden = true;
    await vi.advanceTimersByTimeAsync(2_000);
    hidden = false;
    await vi.advanceTimersByTimeAsync(2_000);
    await expect.element(page.getByText('COMP-2222', { exact: true })).not.toBeInTheDocument();

    await page.getByRole('button', { name: 'Approve Copilot', exact: true }).click();
    await expect.element(page.getByText('COMP-2222', { exact: true })).toBeVisible();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect.element(page.getByText('Copilot approval could not be completed.', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Approve Copilot', exact: true }).click();
    await expect.element(page.getByText('COMP-2222', { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Cancel approval', exact: true }).click();
    await expect.element(page.getByText('Could not cancel Copilot approval.', { exact: true })).toBeVisible();

    // Background refresh sees runner became paired and removes stale copilot flow
    runners = [makeRunner({ id: RUNNER_1, name: 'short-box', isDefault: false, state: 'paired', copilotGrantState: 'active' })];
    await vi.advanceTimersByTimeAsync(10_000);
    await expect.element(page.getByText('COMP-2222', { exact: true })).not.toBeInTheDocument();
  });

  it('ignores rejected fetches when unmounted mid-request and shows default unavailable reason', async () => {
    let started = false;
    const pending = Promise.withResolvers<Response>();
    vi.stubGlobal('fetch', vi.fn(() => {
      started = true;
      return pending.promise;
    }));
    mountPage();
    await vi.waitFor(() => expect(started).toBe(true));
    await unmount(app!);
    app = undefined;
    pending.reject(new DOMException('aborted', 'AbortError'));
    await new Promise((resolve) => setTimeout(resolve, 0));

    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makePayload({
      gateway: { state: 'unavailable', reason: null, endpointId: null, directAddresses: [], relayUrl: null },
    }))));
    mountPage();
    await expect.element(page.getByText(/factory-gateway is not running on this host/)).toBeVisible();
  });

  it('handles clipboard rejection and missing navigator.clipboard without unhandled rejections', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const now = Date.now();
    const ticket = 'sf-pair-1.clip';
    const writeText = vi.fn(async () => {
      throw new DOMException('Permission denied', 'NotAllowedError');
    });
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-clip' });
      if (url === '/api/runners') return Response.json(makePayload());
      if (url === '/api/runners/pairings' && init?.method === 'POST') {
        return Response.json({ pairingId: PAIRING_1, ticket, expiresAt: now + 60_000 }, { status: 201 });
      }
      if (url === `/api/runners/pairings/${PAIRING_1}` && !init?.method) {
        return Response.json({ pairingId: PAIRING_1, state: 'waiting', expiresAt: now + 60_000, runnerId: null });
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    await page.getByRole('button', { name: 'Add runner', exact: true }).click();
    await expect.element(page.getByText(ticket, { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Copy ticket', exact: true }).click();
    expect(writeText).toHaveBeenCalledWith(ticket);
    await expect.element(page.getByRole('alert')).toHaveTextContent('Could not copy to clipboard. Copy the text manually.');
    await expect.element(page.getByRole('button', { name: 'Copy ticket', exact: true })).toBeVisible();

    Object.defineProperty(navigator, 'clipboard', { value: undefined, configurable: true });
    await page.getByRole('button', { name: 'Copy command', exact: true }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Could not copy to clipboard. Copy the text manually.');
    await expect.element(page.getByRole('button', { name: 'Copy command', exact: true })).toBeVisible();
  });

  it('keeps pairing polling and countdown alive when cancel fails transiently', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const now = Date.now();
    let pollCalls = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-cancel-fail' });
      if (url === '/api/runners') return Response.json(makePayload());
      if (url === '/api/runners/pairings' && init?.method === 'POST') {
        return Response.json({ pairingId: PAIRING_1, ticket: 'sf-pair-1.keepalive', expiresAt: now + 60_000 }, { status: 201 });
      }
      if (url === `/api/runners/pairings/${PAIRING_1}` && init?.method === 'DELETE') {
        return new Response(JSON.stringify({
          type: 'about:blank', title: 'Temporary server error', status: 503, code: 'INTERNAL_ERROR', requestId: 'r-503',
        }), { status: 503 });
      }
      if (url === `/api/runners/pairings/${PAIRING_1}` && !init?.method) {
        pollCalls += 1;
        return Response.json({
          pairingId: PAIRING_1,
          state: pollCalls >= 2 ? 'paired' : 'waiting',
          expiresAt: now + 60_000,
          runnerId: pollCalls >= 2 ? RUNNER_1 : null,
        });
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    await page.getByRole('button', { name: 'Add runner', exact: true }).click();
    await expect.element(page.getByText('Waiting for runner to connect…')).toBeVisible();

    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Temporary server error');
    await expect.element(page.getByText('Waiting for runner to connect…')).toBeVisible();

    await vi.advanceTimersByTimeAsync(2_000);
    expect(pollCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pollCalls).toBe(2);
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('Runner paired.'));
    await expect.element(page.getByText('Waiting for runner to connect…')).not.toBeInTheDocument();
  });

  it('prevents overlapping pairing polls and ignores stale in-flight pairing responses and errors after cancel/restart', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const now = Date.now();
    let createCount = 0;
    let pairing1PollCalls = 0;
    let pairing2PollCalls = 0;
    const pairing1Poll = Promise.withResolvers<Response>();
    const pairing2Poll = Promise.withResolvers<Response>();

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-race' });
      if (url === '/api/runners') return Response.json(makePayload());
      if (url === '/api/runners/pairings' && init?.method === 'POST') {
        createCount += 1;
        if (createCount === 1) {
          return Response.json({ pairingId: PAIRING_1, ticket: 'sf-pair-1.first', expiresAt: now + 60_000 }, { status: 201 });
        }
        return Response.json({ pairingId: PAIRING_2, ticket: 'sf-pair-1.second', expiresAt: now + 60_000 }, { status: 201 });
      }
      if (url === `/api/runners/pairings/${PAIRING_1}` && !init?.method) {
        pairing1PollCalls += 1;
        return pairing1Poll.promise;
      }
      if (url === `/api/runners/pairings/${PAIRING_1}` && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url === `/api/runners/pairings/${PAIRING_2}` && !init?.method) {
        pairing2PollCalls += 1;
        if (pairing2PollCalls === 1) return pairing2Poll.promise;
        return Response.json({ pairingId: PAIRING_2, state: 'waiting', expiresAt: now + 60_000, runnerId: null });
      }
      if (url === `/api/runners/pairings/${PAIRING_2}` && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    // Start PAIRING_1 and trigger first poll; a second tick while in flight must NOT overlap
    await page.getByRole('button', { name: 'Add runner', exact: true }).click();
    await expect.element(page.getByText('sf-pair-1.first', { exact: true })).toBeVisible();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pairing1PollCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(pairing1PollCalls).toBe(1);

    // Cancel PAIRING_1 and start PAIRING_2 while PAIRING_1's poll is still in flight
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Add runner', exact: true }).click();
    await expect.element(page.getByText('sf-pair-1.second', { exact: true })).toBeVisible();

    // Now PAIRING_1's stale poll resolves as 'paired' -> must be ignored completely
    pairing1Poll.resolve(Response.json({ pairingId: PAIRING_1, state: 'paired', expiresAt: now + 60_000, runnerId: RUNNER_1 }));
    await Promise.resolve();
    await Promise.resolve();
    expect(showToast).not.toHaveBeenCalled();
    await expect.element(page.getByText('sf-pair-1.second', { exact: true })).toBeVisible();

    // Trigger PAIRING_2 poll, cancel PAIRING_2, then reject its stale poll -> must NOT show stale error
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pairing2PollCalls).toBe(1);
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    pairing2Poll.reject(new Error('stale network failure'));
    await Promise.resolve();
    await Promise.resolve();
    expect(target.querySelector('[role="alert"]')).toBeNull();
  });

  it('prevents overlapping Copilot polls and ignores stale in-flight Copilot responses and errors after cancel/restart', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const now = Date.now();
    let startCount = 0;
    let flow1PollCalls = 0;
    let flow2PollCalls = 0;
    let completeCalls = 0;
    const flow1Poll = Promise.withResolvers<Response>();
    const flow2Poll = Promise.withResolvers<Response>();

    const flow1: FlowStart = {
      flowId: FLOW_1,
      expiresAt: now + 300_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'OLD1-1111' },
    };
    const flow2: FlowStart = {
      flowId: FLOW_2,
      expiresAt: now + 300_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'NEW2-2222' },
    };

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-cp-race' });
      if (url === '/api/runners') {
        return Response.json(makePayload({
          runners: [makeRunner({ id: RUNNER_2, name: 'race-runner', state: 'needs_copilot', isDefault: false, copilotGrantState: null })],
        }));
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant` && init?.method === 'POST') {
        startCount += 1;
        return Response.json(startCount === 1 ? flow1 : flow2);
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_1}` && !init?.method) {
        flow1PollCalls += 1;
        return flow1Poll.promise;
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_1}` && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_2}` && !init?.method) {
        flow2PollCalls += 1;
        return flow2Poll.promise;
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_2}` && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      if (url.endsWith('/complete') && init?.method === 'POST') {
        completeCalls += 1;
        return Response.json(makeRunner({ id: RUNNER_2, name: 'race-runner', state: 'paired' }));
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    // Start FLOW_1 and fire one poll; further ticks while in flight must NOT overlap
    await page.getByRole('button', { name: 'Approve Copilot', exact: true }).click();
    await expect.element(page.getByText('OLD1-1111', { exact: true })).toBeVisible();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(flow1PollCalls).toBe(1);
    await vi.advanceTimersByTimeAsync(4_000);
    expect(flow1PollCalls).toBe(1);

    // Cancel FLOW_1 and start FLOW_2 while FLOW_1's poll is still in flight
    await page.getByRole('button', { name: 'Cancel approval', exact: true }).click();
    await page.getByRole('button', { name: 'Approve Copilot', exact: true }).click();
    await expect.element(page.getByText('NEW2-2222', { exact: true })).toBeVisible();

    // Stale FLOW_1 poll resolves as 'ready' -> must be ignored (no complete call, FLOW_2 remains visible)
    flow1Poll.resolve(Response.json({ state: 'ready' }));
    await Promise.resolve();
    await Promise.resolve();
    expect(completeCalls).toBe(0);
    await expect.element(page.getByText('NEW2-2222', { exact: true })).toBeVisible();

    // Start FLOW_2 poll, cancel FLOW_2, then reject its stale poll -> must NOT show stale error
    await vi.advanceTimersByTimeAsync(2_000);
    expect(flow2PollCalls).toBe(1);
    await page.getByRole('button', { name: 'Cancel approval', exact: true }).click();
    flow2Poll.reject(new Error('stale copilot error'));
    await Promise.resolve();
    await Promise.resolve();
    expect(target.querySelector('[role="alert"]')).toBeNull();
  });

  it('disables Add runner while an active pairing ticket is displayed and re-enables it on cancel, expiry, or completion', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const now = Date.now();
    let createCalls = 0;
    let pollMode: 'waiting' | 'expired' | 'paired' = 'waiting';

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-lock' });
      if (url === '/api/runners') return Response.json(makePayload());
      if (url === '/api/runners/pairings' && init?.method === 'POST') {
        createCalls += 1;
        return Response.json({
          pairingId: createCalls === 1 ? PAIRING_1 : PAIRING_2,
          ticket: `sf-pair-1.ticket-${createCalls}`,
          expiresAt: now + 60_000,
        }, { status: 201 });
      }
      if (url.startsWith('/api/runners/pairings/') && !init?.method) {
        return Response.json({
          pairingId: createCalls === 1 ? PAIRING_1 : PAIRING_2,
          state: pollMode,
          expiresAt: now + 60_000,
          runnerId: pollMode === 'paired' ? RUNNER_1 : null,
        });
      }
      if (url.startsWith('/api/runners/pairings/') && init?.method === 'DELETE') {
        return new Response(null, { status: 204 });
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    const addButton = page.getByRole('button', { name: 'Add runner', exact: true });
    await expect.element(addButton).toBeEnabled();

    // Creating a pairing ticket disables Add runner until cancelled
    await addButton.click();
    await expect.element(page.getByText('sf-pair-1.ticket-1', { exact: true })).toBeVisible();
    await expect.element(addButton).toBeDisabled();
    expect(createCalls).toBe(1);

    // Programmatically dispatching click on the button while activePairing is set stays a no-op
    const rawButton = addButton.element() as HTMLButtonElement;
    rawButton.disabled = false;
    rawButton.click();
    await Promise.resolve();
    expect(createCalls).toBe(1);

    // Cancelling the active pairing re-enables Add runner
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await expect.element(page.getByText('sf-pair-1.ticket-1', { exact: true })).not.toBeInTheDocument();
    await expect.element(addButton).toBeEnabled();

    // Starting again disables Add runner; expiry re-enables it
    pollMode = 'expired';
    await addButton.click();
    await expect.element(page.getByText('sf-pair-1.ticket-2', { exact: true })).toBeVisible();
    await expect.element(addButton).toBeDisabled();
    await vi.advanceTimersByTimeAsync(2_000);
    await expect.element(page.getByText('Expired', { exact: true })).toBeVisible();
    await expect.element(addButton).toBeEnabled();

    // Starting after expiry disables Add runner; completion re-enables it
    pollMode = 'paired';
    await expect.element(page.getByText('sf-pair-1.ticket-2', { exact: true })).not.toBeInTheDocument();
    await page.getByRole('button', { name: 'Generate new pairing ticket' }).click();
    await expect.element(page.getByText('sf-pair-1.ticket-3', { exact: true })).toBeVisible();
    await expect.element(addButton).toBeDisabled();
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(showToast).toHaveBeenCalledWith('Runner paired.'));
    await expect.element(addButton).toBeEnabled();
  });

  it('notifies shell.refreshSummary only when the 10s runner poll sees a changed online count', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let online = false;

    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/runners') {
        return Response.json(makePayload({
          runners: [makeRunner({ id: RUNNER_1, online, linkPath: online ? 'direct' : null })],
        }));
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();
    await expect.element(page.getByText('Offline', { exact: true })).toBeVisible();
    expect(refreshSummary).not.toHaveBeenCalled();

    // Same online count on next 10s poll -> no redundant shell refresh
    await vi.advanceTimersByTimeAsync(10_000);
    await Promise.resolve();
    expect(refreshSummary).not.toHaveBeenCalled();

    // Runner comes online -> 10s poll notifies shell summary
    online = true;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect.element(page.getByText('Online · direct', { exact: true })).toBeVisible();
    expect(refreshSummary).toHaveBeenCalledTimes(1);
  });

  it('keeps one approval poll through a transient list failure and stops it when the list loses access', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const activeCopilotFlow: FlowStart = {
      flowId: FLOW_1, expiresAt: Date.now() + 300_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'FLOW-AAAA' },
    };
    const payload = makePayload({ runners: [makeRunner({ state: 'needs_copilot', activeCopilotFlow })] });
    let status = 200;
    let polls = 0;
    vi.stubGlobal('fetch', async (url: string) => {
      if (url === '/api/runners') return status === 200 ? Response.json(payload) : new Response(null, { status });
      if (url.endsWith(`/copilot-grant/${FLOW_1}`)) { polls++; return Response.json({ state: 'pending' }); }
      throw new Error('Unexpected runner action');
    });
    mountPage();
    const flow = page.getByText('FLOW-AAAA', { exact: true });
    await expect.element(flow).toBeVisible();
    await vi.advanceTimersByTimeAsync(10_000);
    status = 503;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect.element(flow).toBeVisible();
    expect(polls).toBe(10);
    status = 401;
    await vi.advanceTimersByTimeAsync(10_000);
    await expect.element(flow).not.toBeInTheDocument();
    const retired = polls;
    await vi.advanceTimersByTimeAsync(8_000);
    expect(polls).toBe(retired);
  });

  it('re-targets the Copilot polling timer when a background refresh replaces a runner flow', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    const now = Date.now();
    const flowA: FlowStart = {
      flowId: FLOW_1,
      expiresAt: now + 300_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'FLOW-AAAA' },
    };
    const flowB: FlowStart = {
      flowId: FLOW_2,
      expiresAt: now + 300_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'FLOW-BBBB' },
    };

    let currentFlow: FlowStart | null = flowA;
    let paired = false;
    let flowAPolls = 0;
    let flowBPolls = 0;
    let flowBCompletes = 0;

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-replace' });
      if (url === '/api/runners') {
        return Response.json(makePayload({
          runners: [makeRunner({
            id: RUNNER_2,
            name: 'multi-tab-runner',
            state: paired ? 'paired' : 'needs_copilot',
            activeCopilotFlow: paired ? null : currentFlow,
            copilotGrantState: paired ? 'active' : null,
          })],
        }));
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_1}` && !init?.method) {
        flowAPolls += 1;
        return Response.json({ state: 'pending' });
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_2}` && !init?.method) {
        flowBPolls += 1;
        return Response.json({ state: 'ready' });
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_2}/complete` && init?.method === 'POST') {
        flowBCompletes += 1;
        paired = true;
        currentFlow = null;
        return Response.json(makeRunner({ id: RUNNER_2, name: 'multi-tab-runner', state: 'paired', activeCopilotFlow: null }));
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    // Hydrates flow A and polls flow A
    await expect.element(page.getByText('FLOW-AAAA', { exact: true })).toBeVisible();
    const copy = vi.fn<(value: string) => Promise<void>>().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', { value: { writeText: copy }, configurable: true });
    const copyButton = page.getByRole('button', { name: 'Copy runner code' });
    await copyButton.click();
    expect(copy).toHaveBeenCalledOnce();
    expect(copy.mock.calls[0]?.[0] === flowA.browserInstructions.userCode).toBe(true);
    await expect.element(page.getByText('Copied', { exact: true })).toBeVisible();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(flowAPolls).toBe(1);
    expect(flowBPolls).toBe(0);

    // Another tab replaces flow A with flow B; 10s list refresh picks up flow B
    currentFlow = flowB;
    await vi.advanceTimersByTimeAsync(8_000);
    await expect.element(page.getByText('FLOW-BBBB', { exact: true })).toBeVisible();
    await expect.element(page.getByText('FLOW-AAAA', { exact: true })).not.toBeInTheDocument();
    await expect.element(copyButton).toBeVisible();
    await expect.element(page.getByText('Copied', { exact: true })).not.toBeInTheDocument();

    const flowAPollsAtReplacement = flowAPolls;

    // Next 2s poll hits flow B and completes it automatically without polling flow A again
    await vi.advanceTimersByTimeAsync(2_000);
    await vi.waitFor(() => expect(flowBCompletes).toBe(1));
    expect(flowBPolls).toBe(1);
    expect(flowAPolls).toBe(flowAPollsAtReplacement);
    await expect.element(page.getByText('FLOW-BBBB', { exact: true })).not.toBeInTheDocument();
    expect(showToast).toHaveBeenCalledWith('Copilot approved for runner.');
    Reflect.deleteProperty(navigator, 'clipboard');
  });

  it('pins draftSettingsVersion across background refreshes while the settings form is dirty', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let serverSettings: ByocSettingsDto = { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 };
    const patchBodies: unknown[] = [];

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-ver' });
      if (url === '/api/runners') {
        return Response.json(makePayload({ settings: serverSettings }));
      }
      if (url === '/api/settings/byoc' && init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body)) as { version: number };
        patchBodies.push(body);
        if (body.version !== serverSettings.version) {
          return new Response(JSON.stringify({
            type: 'about:blank', title: 'Instance settings have changed', status: 409, code: 'SETTINGS_CHANGED', requestId: 'r-conflict',
          }), { status: 409 });
        }
        return Response.json(serverSettings);
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    const limitInput = page.getByLabelText('Account session limit');
    await expect.element(limitInput).toHaveValue(3);

    // Edit accountSessionLimit locally (form is now dirty at version 1)
    await userEvent.clear(limitInput);
    await userEvent.type(limitInput, '5');

    // Another tab updates settings to version 2 before our 10s background refresh
    serverSettings = { version: 2, relayMode: 'n0', relayUrl: null, accountSessionLimit: 8 };
    await vi.advanceTimersByTimeAsync(10_000);

    // Local dirty inputs stay untouched
    await expect.element(limitInput).toHaveValue(5);

    // Saving must still send draftSettingsVersion (1), triggering SETTINGS_CHANGED instead of overwriting version 2
    await page.getByRole('button', { name: 'Save', exact: true }).click();
    await expect.element(page.getByRole('alert')).toHaveTextContent('Settings changed elsewhere. Reload and try again.');
    expect(patchBodies).toEqual([{
      version: 1,
      relayMode: 'none',
      relayUrl: null,
      accountSessionLimit: 5,
    }]);
    await page.getByRole('button', { name: 'Revert relay changes' }).click();
    await expect.element(limitInput).toHaveValue(8);
    await expect.element(page.getByLabelText(/n0 public relay/i)).toBeChecked();
    await expect.element(page.getByRole('alert')).not.toBeInTheDocument();
    expect(patchBodies).toHaveLength(1);
  });

  it('keeps pairing polling and countdown running across transient errors, recovers cleanly, and halts on terminal errors', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'Date'] });
    const startMs = Date.now();
    let createCalls = 0;
    let pairing1Polls = 0;
    let pairing2Polls = 0;
    let currentRunners: RunnerSummaryDto[] = [];
    const flow: FlowStart = {
      flowId: FLOW_1,
      expiresAt: startMs + 300_000,
      browserInstructions: { url: 'https://github.com/login/device', userCode: 'RECV-7777' },
    };

    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'tok-transient' });
      if (url === '/api/runners') return Response.json(makePayload({ runners: currentRunners }));
      if (url === '/api/runners/pairings' && init?.method === 'POST') {
        createCalls += 1;
        const pairingId = createCalls === 1 ? PAIRING_1 : PAIRING_2;
        return Response.json({ pairingId, ticket: `sf-pair-1.t${createCalls}`, expiresAt: Date.now() + 60_000 }, { status: 201 });
      }
      if (url === `/api/runners/pairings/${PAIRING_1}` && !init?.method) {
        pairing1Polls += 1;
        if (pairing1Polls === 1) {
          return new Response(JSON.stringify({
            type: 'about:blank', title: 'Gateway temporarily unavailable', status: 503, code: 'INTERNAL_ERROR', requestId: 'r-503',
          }), { status: 503 });
        }
        if (pairing1Polls === 2) {
          throw new TypeError('Failed to fetch');
        }
        if (pairing1Polls === 3) {
          return Response.json({ pairingId: PAIRING_1, state: 'waiting', expiresAt: startMs + 60_000, runnerId: null });
        }
        currentRunners = [makeRunner({
          id: RUNNER_2,
          name: 'recovered-box',
          state: 'needs_copilot',
          isDefault: false,
          copilotGrantState: null,
        })];
        return Response.json({ pairingId: PAIRING_1, state: 'needs_copilot', expiresAt: startMs + 60_000, runnerId: RUNNER_2 });
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant` && init?.method === 'POST') {
        return Response.json(flow);
      }
      if (url === `/api/runners/${RUNNER_2}/copilot-grant/${FLOW_1}` && !init?.method) {
        return Response.json({ state: 'pending' });
      }
      if (url === `/api/runners/pairings/${PAIRING_2}` && !init?.method) {
        pairing2Polls += 1;
        return new Response(JSON.stringify({
          type: 'about:blank', title: 'Pairing ticket not found', status: 404, code: 'NOT_FOUND', requestId: 'r-404',
        }), { status: 404 });
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    const addButton = page.getByRole('button', { name: 'Add runner', exact: true });
    await addButton.click();
    await expect.element(page.getByText('expires in 01:00', { exact: true })).toBeVisible();
    await expect.element(addButton).toBeDisabled();

    // Poll 1: transient 503 -> error shown, countdown & polling stay alive
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pairing1Polls).toBe(1);
    await expect.element(page.getByRole('alert')).toHaveTextContent('Gateway temporarily unavailable');
    await expect.element(page.getByText('Waiting for runner to connect…')).toBeVisible();
    await expect.element(page.getByText('expires in 00:58', { exact: true })).toBeVisible();

    // Countdown continues ticking even while error is displayed
    await vi.advanceTimersByTimeAsync(1_000);
    await expect.element(page.getByText('expires in 00:57', { exact: true })).toBeVisible();

    // Poll 2: transient network error -> fallback error shown, timers stay alive
    await vi.advanceTimersByTimeAsync(1_000);
    expect(pairing1Polls).toBe(2);
    await expect.element(page.getByRole('alert')).toHaveTextContent('Pairing status could not be checked.');
    await expect.element(page.getByText('expires in 00:56', { exact: true })).toBeVisible();

    // Poll 3: recovers with waiting -> clears pairingError
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pairing1Polls).toBe(3);
    await vi.waitFor(() => expect(target.querySelector('[role="alert"]')).toBeNull());
    await expect.element(page.getByText('expires in 00:54', { exact: true })).toBeVisible();

    // Poll 4: transitions cleanly to needs_copilot and starts Copilot grant flow
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pairing1Polls).toBe(4);
    await expect.element(page.getByText('RECV-7777', { exact: true })).toBeVisible();
    await expect.element(page.getByText('Waiting for runner to connect…')).not.toBeInTheDocument();
    await expect.element(addButton).toBeEnabled();

    // Terminal 404 error halts polling, clears activePairing, and re-enables Add runner
    await addButton.click();
    await expect.element(page.getByText('sf-pair-1.t2', { exact: true })).toBeVisible();
    await expect.element(addButton).toBeDisabled();
    await vi.advanceTimersByTimeAsync(2_000);
    expect(pairing2Polls).toBe(1);
    await expect.element(page.getByRole('alert')).toHaveTextContent('Pairing ticket not found');
    await expect.element(page.getByText('sf-pair-1.t2', { exact: true })).not.toBeInTheDocument();
    await expect.element(addButton).toBeEnabled();

    await vi.advanceTimersByTimeAsync(6_000);
    expect(pairing2Polls).toBe(1);
  });

  it('displays runningSessions / capacity, Engine ready / Engine unavailable indicators, and loopback guidance banner when relayMode is none', async () => {
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url === '/api/runners') {
        return Response.json(makePayload({
          settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
          runners: [
            makeRunner({ id: RUNNER_1, name: 'ready-box', runningSessions: 2, capacity: 5, parkedSessions: 0, engineAvailable: true }),
            makeRunner({ id: RUNNER_2, name: 'missing-cli-box', isDefault: false, runningSessions: 0, capacity: 3, parkedSessions: 1, engineAvailable: false }),
          ],
        }));
      }
      return new Response(null, { status: 404 });
    }));

    mountPage();

    // Capacity ratio and engine status indicators
    await expect.element(page.getByText('2 / 5 running · 0 parked')).toBeVisible();
    await expect.element(page.getByText('0 / 3 running · 1 parked')).toBeVisible();
    await expect.element(page.getByText('Engine ready', { exact: true })).toBeVisible();
    await expect.element(page.getByText('Engine unavailable', { exact: true })).toBeVisible();
    expect(target.textContent).toMatch(/not a guarantee|admission still depends/i);
    expect(target.textContent).toMatch(/start .*engine/i);

    // Loopback-only remote-runner guidance banner appears when relayMode is 'none'
    const guidance = page.getByText(/Direct-only mode binds the gateway to loopback/);
    await expect.element(guidance).toBeVisible();
    expect(guidance.element().textContent).toContain('127.0.0.1');
    expect(guidance.element().textContent).toContain('iroh-relay');

    // Switching relayMode to 'n0' hides the loopback-only banner
    await page.getByLabelText(/n0 public relay/i).click();
    await expect.element(guidance).not.toBeInTheDocument();
  });
});


describe('RunnersPage telemetry action attribution', () => {
  let telemetryTarget: HTMLDivElement | undefined;
  let telemetryApp: ReturnType<typeof mount> | undefined;

  afterEach(async () => {
    if (telemetryApp) {
      await unmount(telemetryApp);
      telemetryApp = undefined;
    }
    telemetryTarget?.remove();
    telemetryTarget = undefined;
    const stray = getBrowserTelemetry();
    if (stray) await stray.shutdown();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('wraps RunnersPage BYOC settings save in ui.action.settings.save_byoc linked to PATCH /api/settings/byoc', async () => {
    const enabledConfig: TelemetryConfigResponse = {
      enabled: true,
      serviceName: 'software-factory-web',
      serviceVersion: '0.1.0',
      deploymentEnvironment: 'test',
      samplingRatio: 1,
      ingestPath: '/api/telemetry/ingest',
      flushIntervalMs: 60_000,
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/telemetry/config') return Response.json(enabledConfig);
      if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-byoc' });
      if (url === '/api/telemetry/ingest') return new Response(null, { status: 204 });
      if (url === '/api/runners') {
        return Response.json({
          gateway: { state: 'ready', reason: null, endpointId: 'ep-1', directAddresses: ['127.0.0.1:41234'], relayUrl: null },
          settings: { version: 1, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 },
          runners: [],
        });
      }
      if (url === '/api/settings/byoc' && init?.method === 'PATCH') {
        return Response.json({ version: 2, relayMode: 'none', relayUrl: null, accountSessionLimit: 3 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', fetchMock);

    const handle = initBrowserTelemetry({ flushIntervalMs: 60_000 });
    await handle.ready;

    const toastSpy = vi.fn();
    telemetryTarget = document.createElement('div');
    document.body.append(telemetryTarget);
    telemetryApp = mount(RunnersPage, {
      target: telemetryTarget,
      props: { read: readRunners },
      context: shellContext({ showToast: toastSpy, navigate: vi.fn() }),
    });

    const saveBtn = page.getByRole('button', { name: 'Save', exact: true });
    await expect.element(saveBtn).toBeVisible();
    await saveBtn.click();
    await vi.waitFor(() => {
      expect(toastSpy).toHaveBeenCalledWith('BYOC settings saved.');
      expect(fetchMock.mock.calls.filter(([u]) => String(u) === '/api/runners').length).toBeGreaterThanOrEqual(2);
    });
    await vi.waitFor(() => expect(saveBtn.element()).not.toBeDisabled());

    await handle.flush();
    const records = fetchMock.mock.calls
      .filter(([u, init]) => String(u) === '/api/telemetry/ingest' && (init as RequestInit | undefined)?.method === 'POST')
      .flatMap(([, rawInit]) => {
        const body = JSON.parse(String((rawInit as RequestInit | undefined)?.body ?? '{}')) as { records?: BrowserIngestRecord[] };
        return body.records ?? [];
      });

    const actionSpan = records.find((r) => r.signal === 'trace' && r.name === 'ui.action.settings.save_byoc');
    expect(actionSpan).toBeDefined();
    if (actionSpan?.signal === 'trace') {
      const childPatch = records.find(
        (r) =>
          r.signal === 'trace' &&
          r.name === 'ui.http.request' &&
          r.attrs['http.request.method'] === 'PATCH' &&
          r.attrs['http.route'] === '/api/settings/byoc' &&
          r.traceId === actionSpan.traceId &&
          r.parentSpanId === actionSpan.spanId,
      );
      expect(childPatch).toBeDefined();
    }
    await handle.shutdown();
  });
});
