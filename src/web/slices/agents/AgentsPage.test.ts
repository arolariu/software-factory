import { mount, unmount } from 'svelte';
import { afterEach, expect, it, vi } from 'vitest';
import { page, userEvent } from 'vitest/browser';
import { AGENT_GIT_BRANCH, serializeAgentMd } from '../../../shared/slices/agents/format.js';
import type {
  AgentDetail,
  AgentRow,
  AgentVersionContent,
  AgentVersionSummary,
} from '../../../shared/slices/agents/schemas.js';
import AppShell from '../../routes/Portal.test-helper.svelte';
import { fieldMessage, generateAgent } from './api.js';

let cleanup: (() => Promise<void>) | undefined;
let unexpected: string[] = [];

afterEach(async () => {
  await cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
  const seen = unexpected;
  unexpected = [];
  expect(seen).toEqual([]);
});

async function mountAgents() {
  await page.viewport(1280, 820);
  const root = document.createElement('div');
  document.body.append(root);
  const previous = location.href;
  history.replaceState(null, '', '/settings/agents');
  try {
    const app = mount(AppShell, { target: root });
    cleanup = async () => { await unmount(app); root.remove(); };
  } finally {
    history.replaceState(null, '', previous);
  }
  return root;
}

const json = (value: unknown, status = 200) => Response.json(value, { status });
const problem = (status: number, code: string, extra: object = {}) => Response.json(
  { type: 'about:blank', title: code, status, code, requestId: 'req-1', ...extra },
  { status, headers: { 'Content-Type': 'application/problem+json' } },
);

function serve(routes: Record<string, (body: unknown, init?: RequestInit) => Response | Promise<Response>>) {
  const wire = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const method = init?.method ?? 'GET';
    if (path === '/api/build') return json({ revision: null, builtAt: null, runUrl: null });
    if (path === '/api/auth/csrf') return json({ csrfToken: 'fixture' });
    if (path === '/api/me') return json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (method === 'GET' && ['/api/copilot/accounts', '/api/connections', '/api/updates'].includes(path)) {
      return new Response(null, { status: 401 });
    }
    const route = routes[`${method} ${path}`];
    if (!route || (method !== 'GET' && new Headers(init?.headers).get('X-CSRF-Token') !== 'fixture')) {
      unexpected.push(`${method} ${path}`);
      return new Response(null, { status: 500 });
    }
    return route(typeof init?.body === 'string' ? JSON.parse(init.body) : undefined, init);
  });
  vi.stubGlobal('fetch', wire);
  return wire;
}

const at = '2026-12-13T10:00:00.000Z';
const sha1 = '1'.repeat(40);
const sha2 = '2'.repeat(40);

it('appends a page of agents without reloading the selected brief', async () => {
  const first = makeAgent('review-guidance');
  const second = makeAgent('test-guidance');
  let versions = 0;
  serve({
    'GET /api/settings/agents': () => json({ items: [first], nextCursor: 'page-2' }),
    'GET /api/settings/agents?cursor=page-2': () => json({ items: [second], nextCursor: null }),
    'GET /api/settings/agents/review-guidance-id/versions/1': () => { versions++; return json(contentOf(first)); },
  });
  await mountAgents();
  await page.getByRole('button', { name: 'Show more agents' }).click();
  await expect.element(page.getByRole('button', { name: 'test-guidance', exact: true })).toBeVisible();
  expect(versions).toBe(1);
});

const makeAgent = (name: string, extra: Partial<AgentRow> = {}): AgentRow => ({
  id: `${name}-id`,
  name,
  origin: 'owner',
  phase: 'review',
  model: null,
  skills: ['threat-model'],
  tools: ['get_run_context'],
  latestVersion: 1,
  description: `About ${name}`,
  sourceAgent: null,
  sourceRelease: null,
  hiddenCharacters: 0,
  gitBranch: AGENT_GIT_BRANCH,
  gitPath: `agents/${name}.agent.md`,
  gitCommitSha: sha1,
  updatedAt: at,
  ...extra,
});

const planner = makeAgent('planner', {
  origin: 'builtin', phase: 'planning', skills: ['factory-planner'], tools: ['get_run_context', 'submit_plan'],
  description: 'Reads the repo and plans 1 to 6 pieces.', sourceRelease: '0.4.0', gitPath: 'agents/defaults/planner.agent.md',
});
const implementer = makeAgent('implementer', {
  origin: 'builtin', phase: 'implementation', skills: ['factory-implementer'], tools: ['get_run_context'],
  description: 'Executes one piece in an isolated session.', sourceRelease: '0.4.0', gitPath: 'agents/defaults/implementer.agent.md',
});
const reviewer = makeAgent('reviewer', {
  origin: 'builtin', phase: 'review', skills: ['factory-reviewer'], tools: ['get_run_context', 'submit_review'],
  description: 'Audits diffs against acceptance checks.', sourceRelease: '0.4.0', gitPath: 'agents/defaults/reviewer.agent.md',
});
const merger = makeAgent('merger', {
  origin: 'builtin', phase: 'merging', skills: [], tools: ['get_run_context'],
  description: 'Resolves merge conflicts and integrates PRs.', sourceRelease: '0.4.0', gitPath: 'agents/defaults/merger.agent.md',
});
const defaults = [planner, implementer, reviewer, merger];

const auditor = makeAgent('security-auditor', {
  latestVersion: 2, phase: 'review', sourceAgent: 'reviewer', gitCommitSha: sha2,
  description: 'Audits auth flows and vault boundaries.',
});

const versionSummary = (version: number, extra: Partial<AgentVersionSummary> = {}): AgentVersionSummary => ({
  version, contentHash: String(version).repeat(64), author: 'owner', note: `Version ${version}`, createdAt: at,
  sourceRelease: null, hiddenCharacters: 0, gitBranch: AGENT_GIT_BRANCH, gitCommitSha: version === 2 ? sha2 : sha1,
  ...extra,
});

const contentOf = (row: AgentRow, version = row.latestVersion, body = `# ${row.name}\n\nInstructions v${version}.`): AgentVersionContent => ({
  version,
  agentMd: serializeAgentMd({
    name: row.name,
    description: row.description,
    phase: row.phase,
    model: row.model,
    skills: row.skills,
    tools: row.tools,
    body,
  }),
  frontmatter: {
    name: row.name, description: row.description, phase: row.phase, model: row.model, skills: row.skills, tools: row.tools,
  },
  body,
  gitBranch: row.gitBranch,
  gitPath: row.gitPath,
  gitCommitSha: row.gitCommitSha,
});

const detailOf = (row: AgentRow, versions?: AgentVersionSummary[]): AgentDetail => ({
  agent: row,
  versions: versions ?? [versionSummary(row.latestVersion, { author: row.origin === 'builtin' ? 'release' : 'owner' })],
});

it('cancels superseded definition reads and keeps the latest file when a tab is revisited', async () => {
  const firstRead = Promise.withResolvers<Response>();
  let oldSignal: AbortSignal | null | undefined;
  serve({
    'GET /api/settings/agents': () => json({ items: [planner, auditor], nextCursor: null }),
    'GET /api/settings/agents/planner-id/versions/1': (_, init) => {
      if (oldSignal) return json(contentOf(planner, 1, 'Current definition'));
      oldSignal = init?.signal;
      return firstRead.promise;
    },
    'GET /api/settings/agents/security-auditor-id/versions/2': () => json(contentOf(auditor)),
  });
  await page.viewport(1080, 720);
  await mountAgents();
  await page.getByRole('button', { name: auditor.name, exact: true }).click();
  const source = page.getByRole('region', { name: 'Agent source' });
  await expect.element(source).toMatchTextContent('name: security-auditor');
  const tabs = page.getByRole('tablist', { name: 'Open files' });
  await tabs.getByRole('tab', { name: 'security-auditor.agent.md' }).click();
  await userEvent.keyboard('{Home}');
  await expect.element(source).toMatchTextContent('Current definition');
  expect(oldSignal?.aborted).toBe(true);
  firstRead.resolve(json(contentOf(planner, 1, 'Obsolete definition')));
  await page.getByRole('button', { name: 'Factory-managed defaults' }).click();
  await page.getByRole('button', { name: 'Custom agents', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'planner', exact: true })).not.toBeInTheDocument();
  await expect.element(source).toMatchTextContent('Current definition');
});

it('switches open files without overwriting an edit or making defaults editable', async () => {
  const wire = serve({
    'GET /api/settings/agents': () => json({ items: [reviewer, auditor], nextCursor: null }),
    'GET /api/settings/agents/reviewer-id': () => json(detailOf(reviewer)),
    'GET /api/settings/agents/reviewer-id/versions/1': () => json(contentOf(reviewer)),
    'GET /api/settings/agents/security-auditor-id': () => json(detailOf(auditor)),
    'GET /api/settings/agents/security-auditor-id/versions/2': () => json(contentOf(auditor)),
  });
  await mountAgents();
  await page.getByRole('button', { name: auditor.name, exact: true }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const body = page.getByLabelText('System instructions (Markdown)');
  await expect.element(body).toBeVisible();
  const mayUnload = () => window.dispatchEvent(new Event('beforeunload', { cancelable: true }));
  expect(mayUnload()).toBe(true);
  const original = 'Keep my\u200B edit.';
  await body.fill(original);
  expect(mayUnload()).toBe(false);
  await page.getByRole('button', { name: /Go to U\+200B/ }).click();
  await expect.element(body).toHaveFocus();
  expect((body.element() as HTMLTextAreaElement).selectionStart).toBe(7);
  await page.getByRole('button', { name: 'Preview removal' }).click();
  await expect.element(body).toHaveValue(original);
  await page.getByRole('button', { name: 'Strip hidden characters' }).click();
  await page.getByRole('button', { name: 'Undo removal' }).click();
  await expect.element(body).toHaveValue(original);
  await page.getByRole('button', { name: 'Preview removal' }).click();
  await page.getByRole('button', { name: 'Strip hidden characters' }).click();
  await expect.element(body).toHaveValue('Keep my edit.');
  await body.fill('Later edit');
  await body.fill('Keep my edit.');
  await expect.element(page.getByRole('button', { name: 'Undo removal' })).not.toBeInTheDocument();
  const tabs = page.getByRole('tablist', { name: 'Open files' });
  await tabs.getByRole('tab', { name: 'reviewer.agent.md', exact: true }).click();
  expect(mayUnload()).toBe(false);
  await page.getByRole('button', { name: 'Raw .agent.md' }).click();
  await expect.element(page.getByRole('button', { name: 'Delete', exact: true })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Fold frontmatter' }).click();
  await expect.element(page.getByText('name: reviewer', { exact: true })).not.toBeInTheDocument();
  await page.getByRole('button', { name: 'Show frontmatter' }).click();
  await expect.element(page.getByText('name: reviewer', { exact: true })).toBeVisible();
  await tabs.getByRole('tab', { name: 'security-auditor.agent.md' }).click();
  await expect.element(body).toHaveValue('Keep my edit.');
  const dirty = tabs.getByRole('tab', { name: 'security-auditor.agent.md' });
  await expect.element(dirty).toHaveAccessibleDescription(/unsaved/i);
  dirty.element().dispatchEvent(new MouseEvent('auxclick', { bubbles: true, button: 1 }));
  await expect.element(dirty).not.toBeInTheDocument();
  await page.getByRole('button', { name: auditor.name, exact: true }).click();
  await expect.element(body).toHaveValue('Keep my edit.');
  await page.getByRole('button', { name: 'Close others' }).click();
  await expect.element(tabs.getByRole('tab', { name: 'reviewer.agent.md' })).not.toBeInTheDocument();
  await dirty.click();
  await userEvent.keyboard('{Delete}');
  await expect.element(tabs).not.toBeInTheDocument();
  await expect.element(page.getByText(/Select an agent to inspect/)).toBeVisible();
  expect(wire.mock.calls.some(([, init]) => init?.method === 'POST')).toBe(false);
});

it.each(['raw', 'structured'])('recovers invalid %s agent edits parked before a newer commit', async (format) => {
  let latestVersion = 2;
  const posts: unknown[] = [];
  const current = () => ({ ...auditor, latestVersion });
  serve({
    'GET /api/settings/skills': () => json({ items: [], nextCursor: null }),
    'GET /api/settings/agents': () => json({ items: [reviewer, current()], nextCursor: null }),
    'GET /api/settings/agents/reviewer-id': () => json(detailOf(reviewer)),
    'GET /api/settings/agents/reviewer-id/versions/1': () => json(contentOf(reviewer)),
    'GET /api/settings/agents/security-auditor-id': () => json(detailOf(current())),
    'GET /api/settings/agents/security-auditor-id/versions/2': () => json(contentOf(auditor)),
    'GET /api/settings/agents/security-auditor-id/versions/3': () => json(contentOf(auditor, 3, 'Changed elsewhere')),
    'GET /api/settings/agents/security-auditor-id/versions/4': () => json(contentOf(auditor, 4, 'Local change')),
    'POST /api/settings/agents/security-auditor-id/versions': (body) => {
      posts.push(body);
      latestVersion = 4;
      return json({ detail: detailOf(current()), version: 4, created: true }, 201);
    },
  });
  const root = await mountAgents();
  await page.getByRole('button', { name: auditor.name, exact: true }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const source = page.getByLabelText('.agent.md source');
  const description = page.getByLabelText('Description', { exact: true });
  const skills = page.getByLabelText('Attached skills (comma-separated)');
  const body = page.getByLabelText('System instructions (Markdown)');
  const note = page.getByLabelText('Commit note (git history)');
  const invalid = '---\nname: [\n---\n\nLocal change  \n';
  const repaired = contentOf(auditor, 2, 'Local change').agentMd;
  if (format === 'raw') {
    await page.getByRole('button', { name: 'Raw .agent.md' }).click();
    await source.fill(invalid);
  } else {
    await description.fill('');
    await skills.fill('  threat-model,, ');
    await body.fill('Local change');
  }
  await note.fill('Keep this note');
  const park = page.getByRole('tab', { name: 'reviewer.agent.md' });
  const resume = page.getByRole('tab', { name: 'security-auditor.agent.md' });
  await park.click();
  latestVersion = 3;
  await resume.click();
  const commit = page.getByRole('button', { name: 'Save on top of v3' });
  await expect.element(commit).toBeVisible();
  expect(root.querySelector('.conflict')?.textContent).toContain('- Changed elsewhere');
  expect(root.querySelector('.conflict')?.textContent).toContain('Local change');
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(note).toHaveValue('Keep this note');
  if (format === 'raw') {
    await expect.element(source).toHaveValue(invalid);
    await source.fill(repaired);
  } else {
    await expect.element(description).toHaveValue('');
    await expect.element(skills).toHaveValue('  threat-model,, ');
    await expect.element(body).toHaveValue('Local change');
    await description.fill(auditor.description);
  }
  await park.click();
  await resume.click();
  await expect.element(commit).toBeVisible();
  await expect.element(page.getByText(/Draft · base v2/)).toBeVisible();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await page.getByRole('button', { name: 'Review against v3' }).click();
  expect(posts).toEqual([]);
  await commit.click();
  await expect.element(page.getByText(/Committed security-auditor v4/)).toBeVisible();
  expect(posts).toEqual([{ baseVersion: 3, agentMd: repaired, note: 'Keep this note' }]);
});

it('restores a conflicted definition and note against the current revision after switching open files', async () => {
  let latestVersion = 2;
  let writes = 0;
  serve({
    'GET /api/settings/agents': () => json({ items: [reviewer, auditor], nextCursor: null }),
    'GET /api/settings/agents/reviewer-id': () => json(detailOf(reviewer)),
    'GET /api/settings/agents/reviewer-id/versions/1': () => json(contentOf(reviewer)),
    'GET /api/settings/agents/security-auditor-id': () => json(detailOf({ ...auditor, latestVersion })),
    'GET /api/settings/agents/security-auditor-id/versions/2': () => json(contentOf(auditor)),
    'GET /api/settings/agents/security-auditor-id/versions/3': () => json(contentOf(auditor, 3)),
    'GET /api/settings/agents/security-auditor-id/versions/4': () => json(contentOf(auditor, 4)),
    'POST /api/settings/agents/security-auditor-id/versions': () => {
      writes++;
      latestVersion = 3;
      return problem(409, 'AGENT_CHANGED');
    },
  });
  await mountAgents();
  await page.getByRole('button', { name: auditor.name, exact: true }).click();
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  const body = page.getByLabelText('System instructions (Markdown)');
  const note = page.getByLabelText('Commit note (git history)');
  await body.fill('Local changes');
  await note.fill('Keep the note');
  await page.getByRole('button', { name: 'Save & commit v3' }).click();
  await expect.element(page.getByRole('button', { name: 'Save on top of v3' })).toBeVisible();
  const tabs = page.getByRole('tablist', { name: 'Open files' });
  await tabs.getByRole('tab', { name: 'reviewer.agent.md' }).click();
  await expect.element(page.getByRole('heading', { name: 'reviewer', exact: true })).toBeVisible();
  latestVersion = 4;
  await tabs.getByRole('tab', { name: 'security-auditor.agent.md' }).click();
  await expect.element(page.getByRole('button', { name: 'Save on top of v4' })).toBeVisible();
  await page.getByRole('button', { name: 'Keep editing' }).click();
  await expect.element(note).toHaveValue('Keep the note');
  expect((body.element() as HTMLTextAreaElement).value.trim()).toBe('Local changes');
  expect(writes).toBe(1);
});

it('displays the 4 read-only factory defaults with factory-configured models, filters custom agents, and duplicates from the brief', async () => {
  let items = [...defaults, auditor];
  const duplicated = makeAgent('planner-strict', { phase: 'planning', sourceAgent: 'planner', description: planner.description });

  serve({
    'GET /api/settings/agents': () => json({ items, nextCursor: null }),
    'GET /api/settings/agents/planner-id/versions/1': () => json(contentOf(planner)),
    'GET /api/settings/agents/security-auditor-id/versions/2': () => json(contentOf(auditor)),
    'GET /api/settings/agents/planner-strict-id/versions/1': () => json(contentOf(duplicated)),
    'POST /api/settings/agents/planner-id/duplicate': (body) => {
      expect(body).toEqual({ name: 'planner-strict' });
      items = [...items, duplicated];
      return json({ detail: detailOf(duplicated), version: 1, created: true }, 201);
    },
    'DELETE /api/settings/agents/security-auditor-id': () => {
      items = items.filter((item) => item.id !== auditor.id);
      return new Response(null, { status: 204 });
    },
  });

  await mountAgents();
  await expect.element(page.getByRole('heading', { name: 'Agents', exact: true })).toBeVisible();
  await expect.element(page.getByRole('heading', { name: 'Factory-managed defaults' })).toBeVisible();
  for (const name of ['planner', 'implementer', 'reviewer', 'merger']) {
    await expect.element(page.getByRole('button', { name, exact: true })).toBeVisible();
  }
  await expect.element(page.getByText(/Factory-managed defaults are read-only and cannot be removed\./)).toBeVisible();
  await expect.element(page.getByRole('link', { name: 'Agentic Runs settings' })).toHaveAttribute('href', '/settings#agentic');

  // Duplicate planner from the Sticky Brief.
  await userEvent.fill(page.getByLabelText('Duplicate to custom agent'), 'planner-strict');
  await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('Committed planner-strict v1 to software-factory/agents.');

  // Filter custom agents by phase and name.
  await page.getByRole('button', { name: 'Review (1)' }).click();
  await expect.element(page.getByRole('button', { name: 'security-auditor', exact: true })).toBeVisible();
  await userEvent.fill(page.getByLabelText('Filter custom agents by name or skill'), 'no-such-agent');
  await expect.element(page.getByText('No custom agents match this filter.')).toBeVisible();
  await userEvent.clear(page.getByLabelText('Filter custom agents by name or skill'));

  // Select custom agent and delete via inline confirmation.
  await page.getByRole('button', { name: 'security-auditor', exact: true }).click();
  await expect.element(page.getByRole('button', { name: 'Edit', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'Delete', exact: true }).click();
  await page.getByRole('button', { name: 'Delete permanently' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('Deleted security-auditor from software-factory/agents.');
});

it('completes only the active reference token and never grants or invokes a tool', async () => {
  const wire = serve({
    'GET /api/settings/agents': () => json({ items: [], nextCursor: null }),
    'GET /api/settings/skills': () => json({
      items: [{ name: 'first' }, { name: 'second' }, { name: 'second' }, { name: 'secret', archived: true }], nextCursor: 'more',
    }),
  });
  const root = await mountAgents();
  await page.getByRole('button', { name: 'New agent' }).last().click();
  const skills = page.getByLabelText('Attached skills (comma-separated)');
  const tools = page.getByLabelText('Tools (comma-separated)');
  expect(wire.mock.calls.some(([url]) => url === '/api/settings/skills')).toBe(false);
  await skills.fill('first, sec, third');
  const input = skills.element() as HTMLInputElement;
  input.setSelectionRange(10, 10);
  await userEvent.keyboard('{ArrowDown}');
  const option = page.getByRole('option', { name: 'second' });
  await expect.element(option).toBeVisible();
  expect(page.getByRole('listbox', { name: 'Known skills' }).getByRole('option').elements()).toHaveLength(1);
  expect(input.getAttribute('aria-activedescendant')).toBe(option.element().id);
  input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, isComposing: true }));
  await expect.element(skills).toHaveValue('first, sec, third');
  await userEvent.keyboard('{Escape}');
  await expect.element(option).not.toBeInTheDocument();
  await expect.element(skills).toHaveValue('first, sec, third');
  await userEvent.keyboard('{ArrowDown}');
  await option.click();
  await expect.element(skills).toHaveValue('first, second, third');
  expect(input.selectionStart).toBe(13);
  expect(root.textContent).toMatch(/Unverified: third/);
  await tools.fill('get_issue');
  await expect.element(page.getByRole('combobox', { name: 'Tools (comma-separated)' })).not.toBeInTheDocument();
  await expect.element(tools).toHaveAccessibleDescription('Tool names do not grant access.');
  await expect.element(tools).toHaveValue('get_issue');
  await skills.click();
  expect(wire.mock.calls.filter(([url]) => url === '/api/settings/skills')).toHaveLength(1);
  await skills.fill('manual');
  await userEvent.keyboard('{End}{ArrowDown}{Escape}');
  await expect.element(skills).toHaveValue('manual');
  await skills.fill('manual, ');
  await userEvent.keyboard('{ArrowUp}{ArrowUp}');
  await expect.element(page.getByRole('option', { name: 'first' })).toHaveAttribute('aria-selected', 'true');
  await userEvent.keyboard('{Enter}');
  await expect.element(skills).toHaveValue('manual, first');
  expect(wire.mock.calls.some(([, init]) => init?.method && init.method !== 'GET')).toBe(false);
});

it('inspects invisible characters in structured fields without rewriting comma spacing or inactive model input', async () => {
  serve({
    'GET /api/settings/agents': () => json({ items: [], nextCursor: null }),
    'GET /api/settings/skills': () => json({ items: [], nextCursor: null }),
  });
  await mountAgents();
  await page.getByRole('button', { name: 'New agent' }).last().click();
  const skills = page.getByLabelText('Attached skills (comma-separated)');
  const tools = page.getByLabelText('Tools (comma-separated)');
  const description = page.getByLabelText('Description', { exact: true });
  await description.fill('Test\u200B');
  await skills.fill('one,   two\u200D');
  await tools.fill('check\u202E');
  await page.getByRole('button', { name: /Go to U\+200D/ }).click();
  await expect.element(skills).toHaveFocus();
  expect((skills.element() as HTMLInputElement).selectionStart).toBe(10);
  await page.getByRole('button', { name: 'Preview removal' }).click();
  await page.getByRole('button', { name: 'Strip hidden characters' }).click();
  await expect.element(skills).toHaveValue('one,   two');
  await expect.element(tools).toHaveValue('check');
  await expect.element(description).toHaveValue('Test');
  await page.getByRole('button', { name: 'Undo removal' }).click();
  await expect.element(skills).toHaveValue('one,   two\u200D');
  await expect.element(tools).toHaveValue('check\u202E');
});

it('supports manual skill names through failed reads', async () => {
  serve({
    'GET /api/settings/agents': () => json({ items: [], nextCursor: null }),
    'GET /api/settings/skills': () => problem(503, 'UNAVAILABLE'),
  });
  await mountAgents();
  await page.getByRole('button', { name: 'New agent' }).last().click();
  const skills = page.getByLabelText('Attached skills (comma-separated)');
  await skills.fill('manual');
  await expect.element(page.getByText(/Suggestions unavailable/)).toBeVisible();
  await expect.element(skills).toHaveValue('manual');
});

it('cancels an outstanding skill lookup when the editor closes', async () => {
  let signal: AbortSignal | null | undefined;
  const held = Promise.withResolvers<Response>();
  serve({
    'GET /api/settings/agents': () => json({ items: [], nextCursor: null }),
    'GET /api/settings/skills': (_, init) => { signal = init?.signal; return held.promise; },
  });
  await mountAgents();
  await page.getByRole('button', { name: 'New agent' }).last().click();
  await page.getByLabelText('Attached skills (comma-separated)').click();
  await vi.waitFor(() => expect(signal?.aborted).toBe(false));
  await cleanup!();
  cleanup = undefined;
  expect(signal?.aborted).toBe(true);
  held.resolve(json({ items: [], nextCursor: null }));
});

it('shows empty custom agents guidance, supports dual-mode structured/raw editor, AI generation with undo, and saving', async () => {
  let items = [...defaults];
  const createdRow = makeAgent('a11y-reviewer', { phase: 'review', description: 'Checks Svelte a11y.' });
  const generatedMd = serializeAgentMd({
    name: 'a11y-reviewer',
    description: 'Checks Svelte a11y.',
    phase: 'review',
    model: null,
    skills: ['production-proof'],
    tools: ['get_run_context'],
    body: '# A11y Reviewer\n\nVerify contrast.',
  });

  const wire = serve({
    'GET /api/settings/agents': () => json({ items, nextCursor: null }),
    'GET /api/settings/agents/planner-id/versions/1': () => json(contentOf(planner)),
    'GET /api/settings/agents/a11y-reviewer-id/versions/1': () => json(contentOf(createdRow)),
    'POST /api/settings/agents/generate': () => json({ agentMd: generatedMd }),
    'POST /api/settings/agents': (body) => {
      const payload = body as { agentMd: string; note?: string };
      expect(payload.agentMd).toContain('name: a11y-reviewer');
      expect(payload.agentMd).toContain('manual_tool');
      expect(payload.note).toBe('Initial AI agent');
      items = [...items, createdRow];
      return json({ detail: detailOf(createdRow), version: 1, created: true }, 201);
    },
  });

  await mountAgents();
  await expect.element(page.getByText('No custom agents yet')).toBeVisible();
  await page.getByRole('button', { name: 'Generate with AI' }).first().click();
  await expect.element(page.getByRole('heading', { name: 'New custom agent' })).toBeVisible();

  // Generate with AI, undo, then re-generate.
  await userEvent.fill(page.getByLabelText('Describe the custom agent you want Copilot to create'), 'Review Svelte 5 accessibility');
  await page.getByRole('button', { name: 'Generate with AI' }).click();
  await expect.element(page.getByText('Proposal loaded into editor. Review it and choose Save to commit.')).toBeVisible();
  await page.getByRole('button', { name: 'Undo AI replacement' }).click();
  await expect.element(page.getByText('Restored the draft from before the latest AI replacement.')).toBeVisible();
  await page.getByRole('button', { name: 'Generate with AI' }).click();

  // Toggle Structured -> Raw -> malformed Raw blocks switching -> fix -> Structured.
  await page.getByRole('button', { name: 'Raw .agent.md' }).click();
  const rawInput = page.getByLabelText('.agent.md source');
  await expect.element(rawInput).toBeVisible();
  await userEvent.fill(rawInput, '---\nname: true\ndescription: 123\n---\n');
  await expect.element(page.getByText(/line 2.*name/i)).toBeVisible();
  await expect.element(page.getByText(/line 3.*description/i)).toBeVisible();
  await userEvent.fill(rawInput, 'not valid frontmatter');
  await expect.element(page.getByText(/line 1.*frontmatter/i)).toBeVisible();
  await page.getByRole('button', { name: 'Structured form' }).click();
  await expect.element(page.getByText(/Fix these issues in Raw \.agent\.md/)).toBeVisible();
  await userEvent.fill(rawInput, `${generatedMd}\u200B`);
  await page.getByRole('button', { name: /Go to U\+200B/ }).click();
  await expect.element(rawInput).toHaveFocus();
  await page.getByRole('button', { name: 'Preview removal' }).click();
  await page.getByRole('button', { name: 'Strip hidden characters' }).click();
  await expect.element(rawInput).toHaveValue(generatedMd);
  await page.getByRole('button', { name: 'Structured form' }).click();
  await expect.element(page.getByRole('button', { name: 'Undo removal' })).not.toBeInTheDocument();

  // Preview Markdown and save.
  const readsBeforeEditing = wire.mock.calls.length;
  await page.getByLabelText('Tools (comma-separated)').fill('manual_tool');
  await page.getByRole('button', { name: 'Preview Markdown' }).click();
  await expect.element(page.getByRole('region', { name: 'Markdown preview' })).toBeVisible();
  expect(wire.mock.calls).toHaveLength(readsBeforeEditing);
  await userEvent.fill(page.getByLabelText('Commit note (git history)'), 'Initial AI agent');
  page.getByLabelText('Commit note (git history)').element().dispatchEvent(
    new KeyboardEvent('keydown', { key: 's', code: 'KeyS', bubbles: true, metaKey: true }),
  );
  await expect.element(page.getByRole('status')).toHaveTextContent('Committed a11y-reviewer v1 to software-factory/agents.');
});

it('inspects full agent detail with version diff, raw toggle, edit conflict recovery, and upload collision decision', async () => {
  const v1 = contentOf(auditor, 1, 'Check tokens.');
  const v2 = contentOf(auditor, 2, 'Check tokens and vault compensation.');
  const v3Row = { ...auditor, latestVersion: 3 };
  let versionPosts = 0;

  serve({
    'GET /api/settings/agents': () => json({ items: [...defaults, auditor], nextCursor: null }),
    'GET /api/settings/agents/planner-id/versions/1': () => json(contentOf(planner)),
    'GET /api/settings/agents/security-auditor-id': () => json(detailOf(auditor, [versionSummary(2), versionSummary(1)])),
    'GET /api/settings/agents/security-auditor-id/versions/1': () => json(v1),
    'GET /api/settings/agents/security-auditor-id/versions/2': () => json(v2),
    'GET /api/settings/agents/security-auditor-id/versions/3': () => json(contentOf(v3Row, 3, 'Check tokens, vault, neutralizer.')),
    'POST /api/settings/agents/security-auditor-id/versions': () => {
      versionPosts += 1;
      if (versionPosts === 1) return problem(409, 'AGENT_CHANGED');
      return json({ detail: detailOf(v3Row, [versionSummary(3), versionSummary(2), versionSummary(1)]), version: 3, created: true }, 201);
    },
    'POST /api/settings/agents': (body) => {
      const text = (body as { agentMd: string }).agentMd;
      if (text.includes('name: planner')) return problem(409, 'AGENT_NAME_TAKEN');
      return problem(409, 'AGENT_NAME_TAKEN', { existingId: auditor.id });
    },
  });

  const root = await mountAgents();
  await expect.element(page.getByRole('button', { name: 'security-auditor', exact: true })).toBeVisible();
  await page.getByRole('button', { name: 'security-auditor', exact: true }).click();
  await page.getByRole('button', { name: 'Inspect & diff' }).click();

  await expect.element(page.getByRole('heading', { name: 'security-auditor' })).toBeVisible();
  await page.getByRole('button', { name: 'Compare v1 → v2' }).click();
  await expect.element(page.getByText('Changes from v1 to v2')).toBeVisible();
  await page.getByRole('button', { name: 'Raw .agent.md' }).click();
  await expect.element(page.elementLocator(root.querySelector('pre.raw-source')!).getByText('name: security-auditor')).toBeVisible();

  // Trigger edit -> stale conflict -> resolve on top of latest.
  await page.getByRole('button', { name: 'Edit', exact: true }).click();
  await page.getByRole('button', { name: 'Save & commit v3' }).click();
  await expect.element(page.getByRole('alert')).toHaveTextContent('A newer revision (v2) was committed.');
  await page.getByRole('button', { name: 'Save on top of v2' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('Committed security-auditor v3 to software-factory/agents.');

  // Return to catalog and test upload collision for custom agent and reserved built-in.
  await page.getByRole('button', { name: '← Back to agents' }).click();
  const uploadInput = root.querySelector<HTMLInputElement>('input[type="file"]')!;
  const customFile = new File([contentOf(auditor, 2, 'Uploaded update.').agentMd], 'security-auditor.agent.md', { type: 'text/markdown' });
  await userEvent.upload(uploadInput, customFile);
  await expect.element(page.getByText('Decision needed:')).toBeVisible();
  await page.getByRole('button', { name: 'Compare diff first' }).click();
  await page.getByRole('button', { name: 'Commit as v3' }).click();
  await expect.element(page.getByRole('status')).toHaveTextContent('Committed security-auditor v3 to software-factory/agents.');

  const reservedFile = new File([contentOf(planner).agentMd], 'planner.agent.md', { type: 'text/markdown' });
  await userEvent.upload(uploadInput, reservedFile);
  await expect.element(page.getByText(/Reserved name: factory-managed defaults cannot be overwritten/)).toBeVisible();
});

it('covers inspector version switching, duplicate, delete cancel/confirm, export, custom model pin, AI cancel/error, and pagination', async () => {
  const pinnedCustom = makeAgent('pinned-reviewer', {
    phase: 'review',
    model: 'claude-sonnet-4.6',
    skills: [],
    tools: [],
    latestVersion: 2,
    hiddenCharacters: 1,
  });
  const secondPageRow = makeAgent('extra-agent', { phase: 'general', gitCommitSha: null });
  let resolveSlowGen: (() => void) | undefined;
  let genAttempt = 0;

  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:agent');
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

  serve({
    'GET /api/settings/agents': () => json({ items: [...defaults, pinnedCustom], nextCursor: 'next-1' }),
    'GET /api/settings/agents?cursor=next-1': () => json({ items: [secondPageRow], nextCursor: null }),
    'GET /api/settings/agents/planner-id': () => json(detailOf(planner)),
    'GET /api/settings/agents/planner-id/versions/1': () => json(contentOf(planner)),
    'GET /api/settings/agents/pinned-reviewer-id': () => json(detailOf(pinnedCustom, [
      versionSummary(2, { hiddenCharacters: 1, note: null }),
      versionSummary(1, { note: 'Initial' }),
    ])),
    'GET /api/settings/agents/pinned-reviewer-id/versions/2': () => json(contentOf(pinnedCustom, 2, 'Body v2')),
    'GET /api/settings/agents/pinned-reviewer-id/versions/1': () => json(contentOf(pinnedCustom, 1, 'Body v1')),
    'GET /api/settings/agents/extra-agent-id/versions/1': () => new Response(null, { status: 500 }),
    'POST /api/settings/agents/pinned-reviewer-id/versions': () =>
      json({ detail: detailOf(pinnedCustom, [versionSummary(2), versionSummary(1)]), version: 2, created: false }, 200),
    'POST /api/settings/agents/planner-id/duplicate': () =>
      json({ detail: detailOf(pinnedCustom), version: 1, created: true }, 201),
    'DELETE /api/settings/agents/pinned-reviewer-id': () => new Response(null, { status: 204 }),
    'POST /api/settings/agents/generate': (_body, init) => {
      genAttempt += 1;
      if (genAttempt === 1) {
        return new Promise<Response>((_resolve, reject) => {
          resolveSlowGen = () => reject(new DOMException('Aborted', 'AbortError'));
          init?.signal?.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        });
      }
      return problem(422, 'INVALID_AGENT', { fields: [{ field: 'name', code: 'NAME_INVALID' }] });
    },
  });

  try {
    await mountAgents();
    await expect.element(page.getByRole('button', { name: 'Show more agents' })).toBeVisible();

    // Invalid quick duplicate shows alert.
    await userEvent.fill(page.getByLabelText('Duplicate to custom agent'), 'Bad Name');
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    await expect.element(page.getByRole('alert')).toBeVisible();

    // Export default agent from Sticky Brief and inspect default agent full detail.
    await page.getByRole('button', { name: 'Export .agent.md' }).click();
    expect(createObjectURL).toHaveBeenCalled();
    await page.getByRole('button', { name: 'Inspect full' }).click();
    await expect.element(page.getByText(/Factory-managed phase defaults are read-only/)).toBeVisible();
    await page.getByRole('button', { name: 'Export .agent.md' }).click();

    // Duplicate from detail with invalid name then valid name.
    await userEvent.fill(page.getByLabelText('Duplicate as custom agent'), 'Bad Name');
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    await expect.element(page.getByRole('alert')).toBeVisible();
    await userEvent.fill(page.getByLabelText('Duplicate as custom agent'), 'pinned-copy');
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();

    // Now on pinned-reviewer detail: switch version dropdown, no-op save, cancel delete, then confirm delete.
    await expect.element(page.getByRole('heading', { name: 'pinned-reviewer' })).toBeVisible();
    await userEvent.selectOptions(page.getByLabelText('Version'), 'v1 (1111111)');
    await expect.element(page.getByText('Body v1')).toBeVisible();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await page.getByRole('button', { name: 'Save & commit v3' }).click();
    await expect.element(page.getByText(/Nothing changed:/)).toBeVisible();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByRole('button', { name: 'Delete permanently' }).click();

    // Back in catalog: load next page & test brief fetch error fallback.
    const query = page.getByLabelText('Filter custom agents by name or skill');
    await query.fill('pinned-reviewer');
    await expect.element(page.getByText('1 match in loaded items')).toBeVisible();
    await query.fill('extra-agent');
    await expect.element(page.getByText(/in loaded items/)).toBeVisible();
    await page.getByRole('button', { name: 'Show more agents' }).click();
    await expect.element(query).toHaveValue('extra-agent');
    await page.getByRole('button', { name: 'extra-agent', exact: true }).click();
    await query.fill('');
    await expect.element(page.getByText('Open full inspector to read this agent definition.')).toBeVisible();

    // New agent editor: pin custom model, raw preview, cancel AI generation, AI error with fields, and cancel editor.
    await page.getByRole('button', { name: 'New agent' }).click();
    await userEvent.selectOptions(page.getByLabelText('Model policy'), 'custom');
    await userEvent.fill(page.getByLabelText('Pinned model ID'), 'claude-sonnet-4.6');
    await userEvent.fill(page.getByLabelText('Describe the custom agent you want Copilot to create'), 'Slow agent');
    await page.getByRole('button', { name: 'Generate with AI' }).click();
    await page.getByRole('button', { name: 'Cancel generation' }).click();
    resolveSlowGen?.();
    await expect.element(page.getByText('Generation cancelled. Your description and draft are unchanged.')).toBeVisible();
    await page.getByRole('button', { name: 'Generate with AI' }).click();
    await expect.element(page.getByText(/Copilot returned a proposal that needs changes/)).toBeVisible();
    await page.getByRole('button', { name: 'Raw .agent.md' }).click();
    await page.getByRole('button', { name: 'Preview Markdown' }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  } finally {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  }
});

it('opens complete definitions before inspection, including long source, pinned models and upload errors', async () => {
  const longBody = 'Audit every boundary carefully. '.repeat(14);
  const customWithModel = makeAgent('model-agent', {
    model: 'gpt-5.3-codex',
    skills: [],
    tools: [],
    latestVersion: 2,
    gitCommitSha: null,
  });
  const emptyBodyAgent = makeAgent('minimal-agent', {
    skills: ['s1'],
    tools: ['t1'],
    latestVersion: 1,
  });

  const createObjectURL = vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:agent');
  const revokeObjectURL = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});

  // First mount: empty list shows unavailable defaults & empty brief guidance.
  serve({ 'GET /api/settings/agents': () => json({ items: [], nextCursor: null }) });
  await mountAgents();
  await expect.element(page.getByText('Factory defaults are unavailable.')).toBeVisible();
  await expect.element(page.getByText('Select an agent to inspect its definition and git provenance.')).toBeVisible();
  await page.getByRole('button', { name: 'New agent' }).last().click();
  await expect.element(page.getByRole('heading', { name: 'New custom agent' })).toBeVisible();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  await page.getByRole('button', { name: 'Generate with AI' }).last().click();
  await expect.element(page.getByRole('heading', { name: 'New custom agent' })).toBeVisible();
  await cleanup?.();
  cleanup = undefined;

  let postCalls = 0;
  let versionPosts = 0;
  let duplicateCalls = 0;
  const hugeBodyV1 = Array.from({ length: 2005 }, (_, i) => `Old rule ${i + 1}`).join('\n');
  serve({
    'GET /api/settings/agents': () => json({ items: [planner, customWithModel, emptyBodyAgent], nextCursor: null }),
    'GET /api/settings/agents/planner-id/versions/1': () => json(contentOf(planner)),
    'GET /api/settings/agents/model-agent-id/versions/2': () => json(contentOf(customWithModel, 2, longBody)),
    'GET /api/settings/agents/minimal-agent-id/versions/1': () => json({ ...contentOf(emptyBodyAgent, 1, ''), body: '' }),
    'GET /api/settings/agents/model-agent-id': () => json(detailOf(customWithModel, [
      versionSummary(2, { gitCommitSha: null, note: null, author: 'release', sourceRelease: '0.5.0' }),
      versionSummary(1, { gitCommitSha: null, note: null, author: 'release', sourceRelease: null }),
    ])),
    'GET /api/settings/agents/model-agent-id/versions/1': () => json(contentOf(customWithModel, 1, hugeBodyV1)),
    'POST /api/settings/agents/model-agent-id/duplicate': () => {
      duplicateCalls += 1;
      return duplicateCalls === 1 ? new Response(null, { status: 400 }) : new Response(null, { status: 500 });
    },
    'POST /api/settings/agents': () => {
      postCalls += 1;
      if (postCalls === 1) return problem(422, 'INVALID_AGENT', { fields: [{ field: 'description', code: 'REQUIRED' }] });
      if (postCalls === 2) return json({ detail: detailOf(customWithModel), version: 2, created: false }, 200);
      if (postCalls === 3) return problem(409, 'AGENT_NAME_TAKEN', { existingId: customWithModel.id });
      return new Response(null, { status: 500 });
    },
    'POST /api/settings/agents/model-agent-id/versions': () => {
      versionPosts += 1;
      if (versionPosts === 1) return problem(409, 'AGENT_CHANGED');
      if (versionPosts === 2) return problem(422, 'INVALID_AGENT', { fields: [{ field: 'body', code: 'REQUIRED' }] });
      return new Response(null, { status: 500 });
    },
    'POST /api/settings/agents/generate': () => {
      const withModel = serializeAgentMd({
        name: 'gen-pinned',
        description: 'Pinned model test.',
        phase: 'review',
        model: 'gpt-5.3-codex',
        skills: [],
        tools: [],
        body: '# Gen\n\nBody.',
      });
      return postCalls === 0 ? json({ agentMd: withModel }) : new Response(null, { status: 500 });
    },
  });

  try {
    const root = await mountAgents();
    await expect.element(page.getByRole('button', { name: 'model-agent', exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'model-agent', exact: true }).click();
    await expect.element(page.getByText('gpt-5.3-codex')).toBeVisible();
    const source = page.getByRole('region', { name: 'Agent source' });
    await expect.element(source).toMatchTextContent(longBody.trim());
    await page.getByRole('button', { name: 'Fold frontmatter' }).click();
    await expect.element(source).not.toMatchTextContent('name: model-agent');
    await page.getByRole('button', { name: 'Line numbers' }).click();
    await page.getByRole('button', { name: 'Wrap lines' }).click();
    await page.getByRole('button', { name: 'Rendered prompt' }).click();
    await expect.element(source).not.toBeInTheDocument();
    await expect.element(page.getByText(longBody.trim(), { exact: true })).toBeVisible();
    await page.getByRole('button', { name: 'Raw .agent.md' }).click();
    await page.getByRole('button', { name: 'Export .agent.md' }).click();
    await page.getByRole('button', { name: 'Delete', exact: true }).click();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    await page.getByRole('button', { name: 'minimal-agent', exact: true }).click();
    await page.getByRole('button', { name: 'planner', exact: true }).click();
    await expect.element(source).toMatchTextContent('name: planner');

    // Trigger empty file input change (no file) & upload collision -> Cancel.
    const uploadInput = root.querySelector<HTMLInputElement>('input[type="file"]')!;
    uploadInput.dispatchEvent(new Event('change', { bubbles: true }));
    await page.getByRole('button', { name: 'New agent' }).click();
    await userEvent.fill(page.getByLabelText('Describe the custom agent you want Copilot to create'), 'Pinned model agent');
    await page.getByRole('button', { name: 'Generate with AI' }).click();
    await expect.element(page.getByLabelText('Pinned model ID')).toHaveValue('gpt-5.3-codex');
    // Clicking already-active mode is a no-op; switching to raw and saving exercises raw save + INVALID_AGENT fields.
    await page.getByRole('button', { name: 'Structured form' }).click();
    await page.getByRole('button', { name: 'Raw .agent.md' }).click();
    await page.getByRole('button', { name: 'Save & commit v1' }).click();
    await expect.element(page.getByText(/The agent definition was not saved/)).toBeVisible();
    // Second AI generate hits 500 fallback message.
    await page.getByRole('button', { name: 'Generate with AI' }).click();
    await expect.element(page.getByText(/Generation could not be completed/)).toBeVisible();
    // Second save hits created: false -> "Nothing changed" status and closes editor.
    await page.getByRole('button', { name: 'Save & commit v1' }).click();
    await expect.element(page.getByText(/Nothing changed:/)).toBeVisible();
    // Upload collision -> Cancel conflict.
    const rawFile = new File([contentOf(customWithModel, 2, 'v2').agentMd], 'model-agent.agent.md', { type: 'text/markdown' });
    await userEvent.upload(root.querySelector<HTMLInputElement>('input[type="file"]')!, rawFile);
    await expect.element(page.getByText('Decision needed:')).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();
    // Fourth save (from upload) hits generic 500 error in catalog banner.
    await userEvent.upload(root.querySelector<HTMLInputElement>('input[type="file"]')!, rawFile);
    await expect.element(page.getByText(/That action could not be completed/)).toBeVisible();

    // Open custom agent directly into edit mode from Sticky Brief (`startEditing: true`), keep editing on conflict, hit INVALID_AGENT with fields, then cancel edit.
    await page.getByRole('button', { name: 'model-agent', exact: true }).click();
    await page.getByRole('button', { name: 'Edit', exact: true }).click();
    await expect.element(page.getByRole('button', { name: 'Save & commit v3' })).toBeVisible();
    await userEvent.fill(page.getByLabelText('Commit note (git history)'), 'Tighten rules');
    await page.getByRole('button', { name: 'Save & commit v3' }).click();
    await expect.element(page.getByRole('button', { name: 'Keep editing' })).toBeVisible();
    await page.getByRole('button', { name: 'Keep editing' }).click();
    await page.getByRole('button', { name: 'Save & commit v3' }).click();
    await expect.element(page.getByText(/The agent definition was not saved/)).toBeVisible();
    await page.getByRole('button', { name: 'Save & commit v3' }).click();
    await expect.element(page.getByText(/That action could not be completed/)).toBeVisible();
    await page.getByRole('button', { name: 'Cancel', exact: true }).click();

    // Detail inspector: Raw -> Rendered toggle, Export, duplicate 400 + 500 errors, and oversized diff ("Too large to compare.").
    await page.getByRole('button', { name: 'Raw .agent.md' }).click();
    await page.getByRole('button', { name: 'Rendered prompt' }).click();
    await page.getByRole('button', { name: 'Export .agent.md' }).click();
    await userEvent.fill(page.getByLabelText('Duplicate as custom agent'), 'valid-copy');
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    await expect.element(page.getByText(/lowercase letters/)).toBeVisible();
    await page.getByRole('button', { name: 'Duplicate', exact: true }).click();
    await expect.element(page.getByText(/That action could not be completed/)).toBeVisible();
    await page.getByRole('button', { name: 'Compare v1 → v2' }).click();
    await expect.element(page.getByText('Too large to compare.')).toBeVisible();
  } finally {
    createObjectURL.mockRestore();
    revokeObjectURL.mockRestore();
  }
});

it('formats agent field messages and rejects malformed generateAgent responses', async () => {
  expect(fieldMessage({ field: 'agentMd', code: 'TEXT_INVALID' })).toContain('agentMd');
  expect(fieldMessage({ field: 'agentMd', code: 'FILE_TOO_LARGE' })).toMatch(/256 KiB.*\.agent\.md/);
  expect(fieldMessage({ field: 'x', code: 'CUSTOM_CODE' })).toBe('CUSTOM_CODE');

  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input) === '/api/auth/csrf') return json({ csrfToken: 'fixture' });
    return json({ agentMd: '   ' });
  }));
  await expect(generateAgent('Bad', new AbortController().signal)).rejects.toMatchObject({
    code: 'GENERATION_RESPONSE_INVALID',
    status: 502,
  });
});
