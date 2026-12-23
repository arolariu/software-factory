import { mount, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { page } from 'vitest/browser';
import type { CopilotAccountsDto } from '../../../../shared/slices/identity/schemas.js';
import type { RunDetailDto, TakeoverPreviewDto } from '../../../../shared/slices/runs/schemas.js';
import TakeoverDialog from './TakeoverDialog.svelte';

let target: HTMLDivElement;
let instance: ReturnType<typeof mount> | undefined;

beforeEach(() => {
  target = document.createElement('div');
  document.body.append(target);
});

afterEach(async () => {
  if (instance) await unmount(instance);
  instance = undefined;
  vi.unstubAllGlobals();
  target.remove();
});

const samplePreview: TakeoverPreviewDto = {
  runId: 'run-43',
  state: 'working',
  workMode: 'factory_managed',
  ownerDeviceName: 'Work-Laptop',
  epoch: 2,
  snapshotBlobSha: 'a'.repeat(40),
  lastSnapshotAt: '2026-12-10T11:58:00.000Z',
  liveDeviceWarning: true,
  provenanceVerified: false,
  provenanceReason: 'UNSIGNED_COMMIT',
  models: {
    planner: 'claude-sonnet-5',
    implementer: 'gpt-5',
    reviewer: 'claude-sonnet-4',
    merger: 'gpt-5',
  },
  customInstructions: 'Keep public APIs backwards compatible.',
  pendingFeedback: 'Break piece 2 into smaller tests.',
  pieceRetryGuidance: [
    { pieceId: 'p1', title: 'Stable retry scheduling', guidance: 'Add jitter bounds.' },
  ],
  conflictGuidance: 'Prefer async handler.',
};

const sampleAccounts: CopilotAccountsDto = {
  defaultAccountId: 'acc-1',
  items: [
    { id: 'acc-1', host: 'github.com', accountLabel: 'alice (personal)', state: 'connected', entitlement: 'verified' },
    { id: 'acc-2', host: 'github.com', accountLabel: 'alice (work)', state: 'connected', entitlement: 'verified' },
  ],
};

it.each(['resume', 'stop'])('requires explicit offline confirmation to %s a Classic Git mirror', async (intent) => {
  const local = { artifactHead: 'b'.repeat(40), runSha: 'c'.repeat(40), targetSha: 'd'.repeat(40),
    targetRef: 'main', runRef: 'factory/review', planRevision: 2, issueKey: '43', pendingEffects: 1 };
  const posts: object[] = [];
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    if (url.endsWith('/takeover-preview')) return Response.json({ ...samplePreview, local });
    if (url.endsWith('/accounts')) return Response.json(intent === 'resume' ? sampleAccounts : { items: [], defaultAccountId: null });
    if (url.endsWith('/csrf')) return Response.json({ csrfToken: 'csrf' });
    posts.push(JSON.parse(String(init?.body)));
    return Response.json({ run: { state: intent === 'resume' ? 'needs_attention' : 'stopped' } });
  });
  instance = mount(TakeoverDialog, { target, props: { open: true, runId: 'run-43',
    lifetime: new AbortController().signal, onTakenOver: vi.fn() } });
  const confirm = page.getByRole('button', { name: intent === 'stop' ? 'Retire attempt' : 'Recover run', exact: true });
  await expect.element(confirm).toBeDisabled();
  await page.getByRole('checkbox', { name: /previous factory/i }).click();
  expect(posts).toHaveLength(0);
  await confirm.click();
  await vi.waitFor(() => expect(posts).toMatchObject([{ intent, expectedEpoch: 2, expectedBlobSha: samplePreview.snapshotBlobSha,
    local: { confirmed: true, artifactHead: local.artifactHead, runSha: local.runSha, targetSha: local.targetSha } }]));
});

it('describes a local run without a plan, a published ref or uncertain writes', async () => {
  const local = { artifactHead: 'b'.repeat(40), runSha: null, targetSha: 'd'.repeat(40),
    targetRef: 'main', runRef: 'factory/review', planRevision: null, issueKey: '43', pendingEffects: 0 };
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/accounts') ? sampleAccounts
    : { ...samplePreview, liveDeviceWarning: false, local }));
  instance = mount(TakeoverDialog, { target, props: { open: true, runId: 'run-43',
    lifetime: new AbortController().signal, onTakenOver: vi.fn() } });
  await expect.element(page.getByText('Issue #43 · No plan yet')).toBeVisible();
  await expect.element(page.getByText(/not checked out from a published ref/)).toBeVisible();
  expect(target.textContent).not.toMatch(/uncertain writes|recently published an update/);
});

it.each([
  ['Custom instructions', { customInstructions: 'Keep APIs stable.' }, 'Keep APIs stable.'],
  ['Pending plan feedback', { pendingFeedback: 'Split piece 2.' }, 'Split piece 2.'],
  ['Retry guidance · Scheduler', { pieceRetryGuidance: [{ pieceId: 'p1', title: 'Scheduler', guidance: 'Add jitter.' }] }, 'Add jitter.'],
  ['Conflict resolution guidance', { conflictGuidance: 'Prefer main.' }, 'Prefer main.'],
] as const)('asks for review when the snapshot holds only %s', async (label, saved, text) => {
  vi.stubGlobal('fetch', async (url: string) => Response.json(url.endsWith('/accounts') ? sampleAccounts : {
    ...samplePreview, customInstructions: null, pendingFeedback: null, pieceRetryGuidance: [], conflictGuidance: null, ...saved,
  }));
  instance = mount(TakeoverDialog, { target, props: { open: true, runId: 'run-43',
    lifetime: new AbortController().signal, onTakenOver: vi.fn() } });
  const review = page.getByRole('region', { name: 'Instructions and feedback to review' });
  await expect.element(review.getByText(text)).toBeVisible();
  expect([...review.element().querySelectorAll('.entry-label')].map((entry) => entry.textContent)).toEqual([label]);
  await expect.element(review.getByRole('checkbox', { name: /Clear instructions/ })).not.toBeChecked();
});

it.each([
  ['answers', 'before'], ['answers', 'after'], ['fails', 'before'], ['fails', 'after'],
] as const)('ignores the closed dialog\'s preview when it %s %s the reopened dialog has its own', async (outcome, order) => {
  const first = Promise.withResolvers<Response>();
  const second = Promise.withResolvers<Response>();
  const previews = [first, second];
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('/accounts') ? Response.json(sampleAccounts) : previews.shift()!.promise);
  const open = fromStore(writable(true));
  instance = mount(TakeoverDialog, { target, props: { get open() { return open.current; }, set open(value) { open.current = value; },
    runId: 'run-43', lifetime: new AbortController().signal, onTakenOver: vi.fn() } });
  const loading = page.getByText('Loading takeover preview…');
  await expect.element(loading).toBeVisible();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await vi.waitFor(() => expect(open.current).toBe(false));
  open.current = true;
  await vi.waitFor(() => expect(previews).toHaveLength(0));

  const answerFirst = async () => {
    const late = outcome === 'answers' ? Response.json(samplePreview) : Response.json({ code: 'NOT_FOUND' }, { status: 404 });
    first.resolve(late);
    await vi.waitFor(() => expect(late.bodyUsed).toBe(true));
    await new Promise((resolve) => setTimeout(resolve, 0));
  };
  if (order === 'before') {
    await answerFirst();
    await expect.element(loading).toBeVisible();
  }
  second.resolve(Response.json({ ...samplePreview, ownerDeviceName: 'Home-Desktop', epoch: 3, liveDeviceWarning: false,
    provenanceVerified: true, provenanceReason: null }));
  await expect.element(page.getByText('Home-Desktop (epoch 3)')).toBeVisible();
  if (order === 'after') await answerFirst();
  expect(target.textContent).toContain('Home-Desktop (epoch 3)');
  expect(target.textContent).not.toContain('Work-Laptop');
  expect(target.querySelector('[role="alert"]')).toBeNull();
});

it('displays liveDeviceWarning, unverified provenance warning, guidance review, and submits clearGuidance: true when checked', async () => {
  let takeoverBody: Record<string, unknown> | undefined;
  const onTakenOver = vi.fn();
  const takenDetail = { run: { runId: 'run-43', state: 'needs_attention' } } as unknown as RunDetailDto;

  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/runs/run-43/takeover-preview') return Response.json(samplePreview);
    if (url === '/api/copilot/accounts') return Response.json(sampleAccounts);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-tok' });
    if (url === '/api/runs/run-43/takeover' && init?.method === 'POST') {
      takeoverBody = JSON.parse(String(init.body)) as Record<string, unknown>;
      return Response.json(takenDetail);
    }
    return new Response(null, { status: 404 });
  }));

  const controller = new AbortController();
  instance = mount(TakeoverDialog, {
    target,
    props: { open: true, runId: 'run-43', lifetime: controller.signal, onTakenOver },
  });

  await expect.element(page.getByText('Work-Laptop (epoch 2)')).toBeVisible();
  await expect.element(page.getByText(/claude-sonnet-5/)).toBeVisible();
  await expect.element(page.getByText(/Recent activity warning:/i)).toBeVisible();
  await expect.element(page.getByText(/published a run update within the last 5 minutes/i)).toBeVisible();
  await expect.element(page.getByText(/unsigned commit|could not be verified/i)).toBeVisible();
  await expect.element(page.getByText('Keep public APIs backwards compatible.')).toBeVisible();
  await expect.element(page.getByText('Break piece 2 into smaller tests.')).toBeVisible();
  await expect.element(page.getByText('Add jitter bounds.')).toBeVisible();
  await expect.element(page.getByText('Prefer async handler.')).toBeVisible();
  await expect.element(page.getByText(/LOCAL_SESSION_TRANSFERRED|local sessions cannot be resumed/i)).toBeVisible();

  await page.getByLabelText('Clear instructions and feedback on takeover').click();
  await page.getByLabelText('Copilot account').selectOptions('acc-2');
  await page.getByRole('button', { name: 'Take over run' }).click();

  await vi.waitFor(() => expect(onTakenOver).toHaveBeenCalledOnce());
  expect(takeoverBody).toMatchObject({
    expectedEpoch: 2,
    expectedBlobSha: 'a'.repeat(40),
    copilotAccountId: 'acc-2',
    intent: 'resume',
    clearGuidance: true,
  });
  expect(typeof takeoverBody?.['requestId']).toBe('string');
});

it('shows calm last-synced note when snapshot is older than 5 minutes and omits warnings when provenance is verified', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/runs/run-43/takeover-preview') {
      return Response.json({
        ...samplePreview,
        workMode: 'github_managed',
        lastSnapshotAt: '2026-12-10T11:30:00.000Z',
        liveDeviceWarning: false,
        provenanceVerified: true,
        provenanceReason: null,
        customInstructions: null,
        pendingFeedback: null,
        pieceRetryGuidance: [],
        conflictGuidance: null,
      });
    }
    if (url === '/api/copilot/accounts') return Response.json(sampleAccounts);
    return new Response(null, { status: 404 });
  }));

  const controller = new AbortController();
  instance = mount(TakeoverDialog, {
    target,
    props: { open: true, runId: 'run-43', lifetime: controller.signal, onTakenOver: vi.fn() },
  });

  await expect.element(page.getByRole('button', { name: 'Take over run' })).toBeEnabled();
  await expect.element(page.getByText(/Recent activity warning:/i)).not.toBeInTheDocument();
  await expect.element(page.getByText(/Last synced snapshot from Work-Laptop was/i)).toBeVisible();
  await expect.element(page.getByText(/may still be online if the run has been waiting without state changes/i)).toBeVisible();
  await expect.element(page.getByText(/unsigned commit|could not be verified/i)).not.toBeInTheDocument();
  await expect.element(page.getByLabelText('Clear instructions and feedback on takeover')).not.toBeInTheDocument();
});

it('shows load failures and closes when no connected Copilot account is available', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/runs/run-43/takeover-preview') return Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: 503 });
    if (url === '/api/copilot/accounts') {
      return Response.json({ defaultAccountId: null, items: [{
        id: 'acc-offline', host: 'github.com', accountLabel: 'offline', state: 'requires_auth', entitlement: 'unknown',
      }] });
    }
    return new Response(null, { status: 404 });
  }));

  const controller = new AbortController();
  instance = mount(TakeoverDialog, {
    target,
    props: { open: true, runId: 'run-43', lifetime: controller.signal, onTakenOver: vi.fn() },
  });

  await expect.element(page.getByRole('alert')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Take over run' })).toBeDisabled();
  await page.getByRole('button', { name: 'Cancel' }).click();
  await vi.waitFor(() => expect(document.querySelector('dialog')?.open).toBe(false));
});

it('renders alternate provenance, missing owner, invalid date, and no-account fallbacks', async () => {
  vi.stubGlobal('fetch', vi.fn(async (url: string) => {
    if (url === '/api/runs/run-43/takeover-preview') {
      return Response.json({
        ...samplePreview,
        ownerDeviceName: null,
        lastSnapshotAt: 'not-a-date',
        liveDeviceWarning: false,
        provenanceVerified: false,
        provenanceReason: 'DIFFERENT_AUTHOR',
        workMode: 'github_managed',
        customInstructions: null,
        pendingFeedback: null,
        pieceRetryGuidance: [],
        conflictGuidance: null,
      });
    }
    if (url === '/api/copilot/accounts') {
      return Response.json({ defaultAccountId: null, items: [{
        id: 'acc-offline', host: 'github.com', accountLabel: 'offline', state: 'requires_auth', entitlement: 'unknown',
      }] });
    }
    return new Response(null, { status: 404 });
  }));

  const controller = new AbortController();
  instance = mount(TakeoverDialog, {
    target,
    props: { open: true, runId: 'run-43', lifetime: controller.signal, onTakenOver: vi.fn() },
  });

  await expect.element(page.getByText(/Last synced snapshot from Another device was not-a-date/)).toBeVisible();
  await expect.element(page.getByText(/authored by a different GitHub account/i)).toBeVisible();
  await expect.element(page.getByText('Connect a Copilot account in Settings before taking over this run.')).toBeVisible();
  await expect.element(page.getByRole('button', { name: 'Take over run' })).toBeDisabled();
});

it('creates a new request after a definitive refusal and reuses it after an uncertain failure', async () => {
  const requestIds: string[] = [];
  let attempt = 0;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/runs/run-43/takeover-preview') return Response.json(samplePreview);
    if (url === '/api/copilot/accounts') return Response.json(sampleAccounts);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-tok' });
    if (url === '/api/runs/run-43/takeover' && init?.method === 'POST') {
      const body = JSON.parse(String(init.body)) as { requestId: string };
      requestIds.push(body.requestId);
      attempt += 1;
      if (attempt === 1) return Response.json({ code: 'RUN_STATE_CHANGED' }, { status: 409 });
      return Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: 503 });
    }
    return new Response(null, { status: 404 });
  }));

  const controller = new AbortController();
  instance = mount(TakeoverDialog, {
    target,
    props: { open: true, runId: 'run-43', lifetime: controller.signal, onTakenOver: vi.fn() },
  });

  const button = page.getByRole('button', { name: 'Take over run' });
  await expect.element(button).toBeEnabled();
  await button.click();
  await expect.element(page.getByText(/The run changed on the artifact branch/i)).toBeVisible();
  await button.click();
  await expect.element(page.getByText('Unavailable · reason not recognized')).toBeVisible();
  await button.click();
  await vi.waitFor(() => expect(requestIds).toHaveLength(3));
  expect(requestIds[1]).not.toBe(requestIds[0]);
  expect(requestIds[2]).toBe(requestIds[1]);

  await page.getByLabelText('Copilot account').selectOptions('acc-2');
  await button.click();
  await vi.waitFor(() => expect(requestIds).toHaveLength(4));
  expect(requestIds[3]).not.toBe(requestIds[2]);
  await page.getByLabelText('Clear instructions and feedback on takeover').click();
  await button.click();
  await vi.waitFor(() => expect(requestIds).toHaveLength(5));
  expect(requestIds[4]).not.toBe(requestIds[3]);
});

it('treats 400 as definitive and 408/429 as uncertain, with first-account fallback', async () => {
  const requestIds: string[] = [];
  const statuses = [400, 408, 429, 429];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/runs/run-43/takeover-preview') return Response.json(samplePreview);
    if (url === '/api/copilot/accounts') {
      return Response.json({ ...sampleAccounts, defaultAccountId: 'missing-account' });
    }
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-tok' });
    if (url === '/api/runs/run-43/takeover' && init?.method === 'POST') {
      requestIds.push((JSON.parse(String(init.body)) as { requestId: string }).requestId);
      return Response.json({ code: 'TEMPORARILY_UNAVAILABLE' }, { status: statuses.shift()! });
    }
    return new Response(null, { status: 404 });
  }));

  const controller = new AbortController();
  instance = mount(TakeoverDialog, {
    target,
    props: { open: true, runId: 'run-43', lifetime: controller.signal, onTakenOver: vi.fn() },
  });
  const select = page.getByLabelText('Copilot account');
  await expect.element(select).toHaveValue('acc-1');
  const button = page.getByRole('button', { name: 'Take over run' });
  await button.click();
  await vi.waitFor(() => expect(requestIds).toHaveLength(1));
  await button.click();
  await vi.waitFor(() => expect(requestIds).toHaveLength(2));
  expect(requestIds[1]).not.toBe(requestIds[0]);
  await button.click();
  await vi.waitFor(() => expect(requestIds).toHaveLength(3));
  expect(requestIds[2]).toBe(requestIds[1]);
  await button.click();
  await vi.waitFor(() => expect(requestIds).toHaveLength(4));
  expect(requestIds[3]).toBe(requestIds[2]);
});

it('handles generic preview/submit failures without codes, live warning with null owner name, and backdrop click close', async () => {
  let failPreview = true;
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (url === '/api/runs/run-43/takeover-preview') {
      if (failPreview) {
        failPreview = false;
        return new Response(null, { status: 500 });
      }
      return Response.json({ ...samplePreview, ownerDeviceName: null, liveDeviceWarning: true });
    }
    if (url === '/api/copilot/accounts') return Response.json(sampleAccounts);
    if (url === '/api/auth/csrf') return Response.json({ csrfToken: 'csrf-tok' });
    if (url === '/api/runs/run-43/takeover' && init?.method === 'POST') {
      return new Response(null, { status: 500 });
    }
    return new Response(null, { status: 404 });
  }));

  const controller = new AbortController();
  instance = mount(TakeoverDialog, {
    target,
    props: { open: true, runId: 'run-43', lifetime: controller.signal, onTakenOver: vi.fn() },
  });

  await expect.element(page.getByText('Could not load takeover preview. Refresh and try again.')).toBeVisible();
  await unmount(instance);
  instance = undefined;

  instance = mount(TakeoverDialog, {
    target,
    props: { open: true, runId: 'run-43', lifetime: controller.signal, onTakenOver: vi.fn() },
  });
  await expect.element(page.getByText(/Another device published a run update within the last 5 minutes/)).toBeVisible();
  await page.getByRole('button', { name: 'Take over run' }).click();
  await expect.element(page.getByText(/Takeover wasn't confirmed/)).toBeVisible();

  const dialog = target.querySelector<HTMLDialogElement>('dialog')!;
  dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }));
  await vi.waitFor(() => expect(dialog.open).toBe(false));
});
