import { mount, unmount } from 'svelte';
import { expect, vi } from 'vitest';
import { page } from 'vitest/browser';
import type {
  SkillDetail, SkillFile, SkillFrontmatter, SkillRow, SkillVersionFiles, SkillVersionSummary,
} from '../../../shared/slices/skills/schemas.js';
import AppShell from '../../routes/Portal.test-helper.svelte';

let cleanup: (() => Promise<void>) | undefined;
let unexpected: string[] = [];

export async function resetSkillsTestHarness(): Promise<void> {
  await cleanup?.();
  cleanup = undefined;
  vi.unstubAllGlobals();
  const seen = unexpected;
  unexpected = [];
  expect(seen).toEqual([]);
}

export function mountSkills(): HTMLDivElement {
  const root = document.createElement('div');
  document.body.append(root);
  const previous = location.href;
  history.replaceState(null, '', '/settings/skills');
  try {
    const app = mount(AppShell, { target: root });
    cleanup = async () => { await unmount(app); root.remove(); };
  } finally {
    history.replaceState(null, '', previous);
  }
  return root;
}

export const json = (value: unknown, status = 200) => Response.json(value, { status });
export const problem = (status: number, code: string, extra: object = {}) => Response.json(
  { type: 'about:blank', title: code, status, code, requestId: 'request', ...extra },
  { status, headers: { 'Content-Type': 'application/problem+json' } },
);

export function serve(routes: Record<string, (body: unknown, init?: RequestInit) => Response | Promise<Response>>) {
  const wire = vi.fn(async (url: RequestInfo | URL, init?: RequestInit) => {
    const path = String(url);
    const method = init?.method ?? 'GET';
    if (path === '/api/build') return json({ revision: null, builtAt: null, runUrl: null });
    if (path === '/api/auth/csrf') return json({ csrfToken: 'fixture' });
    if (method === 'GET' && path === '/api/me') return json({ user: { id: 'owner', displayName: 'Owner' }, accounts: [] });
    if (method === 'GET' && ['/api/copilot/accounts', '/api/connections'].includes(path)) {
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

export const at = '2026-11-28T09:30:00.000Z';
export const skill = (name: string, extra: Partial<SkillRow> = {}): SkillRow => ({
  id: `${name}-id`, name, origin: 'owner', archived: false, latestVersion: 1, description: `About ${name}`, sourceRelease: null,
  hiddenCharacters: 0, updatedAt: at, ...extra,
});
export const planner = skill('factory-planner', {
  origin: 'builtin', latestVersion: 2, sourceRelease: '0.3.0', description: 'Plans one piece of work',
});
export const otherBuiltIns = ['factory-implementer', 'factory-visual-evidence', 'factory-reviewer', 'factory-merger'].map((name) =>
  skill(name, { origin: 'builtin', latestVersion: 2, sourceRelease: '0.3.0' }));
export const conventions = skill('repo-conventions', {
  latestVersion: 2, hiddenCharacters: 1, description: 'Coding conventions for acme services',
});
export const listing = (...items: SkillRow[]) => json({ items, nextCursor: null });
export const summary = (version: number, extra: Partial<SkillVersionSummary> = {}): SkillVersionSummary => ({
  version, contentHash: String(version).repeat(64), author: 'owner', note: null, createdAt: at, sourceRelease: null,
  hiddenCharacters: 0, files: [{ path: 'SKILL.md', encoding: 'text', bytes: 64 }], ...extra,
});
export const detailOf = (row: SkillRow, versions = [summary(2), summary(1)]): SkillDetail =>
  ({ skill: row, versions, references: { defaultLoadouts: 0 } });
export const saved = (row: SkillRow, version: number, created = true) =>
  json({ detail: detailOf({ ...row, latestVersion: version }, [summary(version)]), version, created }, created ? 201 : 200);
export const conventionsMd = (body: string) => `---\nname: repo-conventions\ndescription: Coding conventions for acme services\n---\n${body}`;
export const versionOf = (version: number, files: SkillFile[], body: string, frontmatter: Partial<SkillFrontmatter> = {}): SkillVersionFiles =>
  ({ version, files, body, frontmatter: { name: 'repo-conventions', description: 'Coding conventions for acme services', ...frontmatter } });
export const spaces = conventionsMd('Use spaces.\n');
export const tabs = conventionsMd('Use tabs.\n');

export const rowOf = (root: HTMLElement, name: string) =>
  [...root.querySelectorAll('li')].find((item) => item.querySelector('button')?.textContent === name);
export const chips = (element: Element) => [...element.querySelectorAll('.chip')].map((chip) => chip.textContent);
export const field = (root: HTMLElement, term: string) =>
  [...root.querySelectorAll('dt')].find((entry) => entry.textContent === term)?.nextElementSibling?.textContent;
export const alertText = (root: HTMLElement) => root.querySelector('[role=alert]')?.textContent?.trim() ?? '';
export const change = (root: HTMLElement, path: string) =>
  [...root.querySelectorAll('h4')].find((heading) => heading.textContent === path)?.parentElement;
export const texts = (element: Element | null | undefined, selector: string) =>
  [...element?.querySelectorAll(selector) ?? []].map((entry) => entry.textContent);

export async function open(root: HTMLElement, name: string) {
  await page.getByRole('button', { name, exact: true }).click();
  await vi.waitFor(() => expect(root.querySelector('h2')?.textContent).toBe(name));
}

export function chooseFolder(entries: Record<string, BlobPart>) {
  const input = page.getByLabelText('Upload folder…').element() as HTMLInputElement;
  const transfer = new DataTransfer();
  for (const [path, content] of Object.entries(entries)) {
    const file = new File([content], path.slice(path.lastIndexOf('/') + 1));
    Object.defineProperty(file, 'webkitRelativePath', { value: path });
    transfer.items.add(file);
  }
  input.files = transfer.files;
  input.dispatchEvent(new Event('change', { bubbles: true }));
}
