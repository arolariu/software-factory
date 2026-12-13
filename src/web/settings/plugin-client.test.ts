import { afterEach, expect, it, vi } from 'vitest';
import {
  acceptPluginServerListing, addPluginVersion, archivePlugin, bytesToBase64, confirmPluginServerSecret,
  createPlugin, deletePlugin, deletePluginServerSecret, exportPluginUrl, formatByteCount, getPluginDetail,
  getPluginVersion, importPluginZip, listPlugins, listPluginServerTools, pluginFieldMessage, pluginProblemMessage,
  restorePlugin, setPluginServerSecret, starterFileStub, starterPluginFiles,
} from './plugin-client.js';

afterEach(() => {
  vi.unstubAllGlobals();
});

it('scaffolds starter plugin files and per-part file stubs cleanly', () => {
  const all = starterPluginFiles('acme-kit', 'Release tools', { agent: true, skill: true, mcp: true, doc: true });
  expect(all.map((f) => f.path)).toEqual([
    'plugin.json',
    'com.github.copilot/agents/specialist.md',
    'skills/starter-check/SKILL.md',
    'mcp.json',
    'com.github.copilot/rules/guidelines.md',
    'scripts/verify.sh',
  ]);
  expect(all.find((f) => f.path === 'scripts/verify.sh')?.mode).toBe('100755');

  const minimal = starterPluginFiles('bare-kit', '', { agent: false, skill: false, mcp: false, doc: false });
  expect(minimal.map((f) => f.path)).toEqual(['plugin.json']);

  expect(starterFileStub('scripts/check.sh')).toContain('#!/usr/bin/env bash');
  expect(starterFileStub('skills/lint/SKILL.md')).toContain('name: lint');
  expect(starterFileStub('com.github.copilot/agents/auditor.md')).toContain('name: auditor');
  expect(starterFileStub('mcp.json')).toContain('"mcpServers"');
  expect(starterFileStub('docs/runbook.md')).toContain('# runbook');
});

it('encodes bytes to base64, formats byte counts, builds export URLs, and maps error messages', () => {
  expect(bytesToBase64(new Uint8Array([72, 105, 33]))).toBe('SGkh');
  expect(formatByteCount(512)).toBe('512B');
  expect(formatByteCount(2048)).toBe('2.0K');
  expect(exportPluginUrl('p/1')).toBe('/api/settings/plugins/p%2F1/export');
  expect(exportPluginUrl('p/1', 3)).toBe('/api/settings/plugins/p%2F1/export?version=3');
  expect(pluginProblemMessage('PLUGIN_NAME_TAKEN')).toContain('already exists');
  expect(pluginProblemMessage('PLUGIN_CHANGED')).toContain('changed');
  expect(pluginProblemMessage('UNKNOWN_CODE')).toContain('could not be completed');
  expect(pluginFieldMessage({ field: 'name', code: 'NAME_INVALID' })).toContain('lowercase');
  expect(pluginFieldMessage({ field: 'archive', code: 'LINK_NOT_ALLOWED' })).toContain('Symbolic');
  expect(pluginFieldMessage({ field: 'files[0]', code: 'OTHER_CODE' })).toContain('files[0]');
});

it('calls the expected plugin API endpoints with CSRF tokens on writes', async () => {
  const calls: { url: string; method: string }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method });
    if (url === '/api/auth/csrf') return new Response(JSON.stringify({ csrfToken: 'tok' }), { status: 200 });
    if (method === 'DELETE') return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ ok: true }), { status: 200 });
  }));

  const { signal } = new AbortController();
  await listPlugins({ archived: true, cursor: 'abc' }, signal);
  await getPluginDetail('p1', signal);
  await getPluginVersion('p1', 2, signal);
  await createPlugin({ name: 'a', files: [{ path: 'docs/a.md', text: 'x' }] }, signal);
  await addPluginVersion('p1', { baseVersion: 1, files: [{ path: 'docs/a.md', text: 'y' }] }, signal);
  await importPluginZip({ zipBase64: 'UEs=', dryRun: true }, signal);
  await archivePlugin('p1', signal);
  await restorePlugin('p1', signal);
  await deletePlugin('p1', signal);
  await setPluginServerSecret('s1', 'TOK', 'val', signal);
  await deletePluginServerSecret('s1', 'TOK', signal);
  await confirmPluginServerSecret('s1', 'TOK', signal);
  await listPluginServerTools('s1', signal);
  await acceptPluginServerListing('s1', 'l1', signal);

  expect(calls.filter((c) => c.url !== '/api/auth/csrf')).toEqual([
    { url: '/api/settings/plugins?archived=true&cursor=abc', method: 'GET' },
    { url: '/api/settings/plugins/p1', method: 'GET' },
    { url: '/api/settings/plugins/p1/versions/2', method: 'GET' },
    { url: '/api/settings/plugins', method: 'POST' },
    { url: '/api/settings/plugins/p1/versions', method: 'POST' },
    { url: '/api/settings/plugins/import-zip', method: 'POST' },
    { url: '/api/settings/plugins/p1/archive', method: 'POST' },
    { url: '/api/settings/plugins/p1/restore', method: 'POST' },
    { url: '/api/settings/plugins/p1', method: 'DELETE' },
    { url: '/api/settings/mcp-servers/s1/secrets/TOK', method: 'PUT' },
    { url: '/api/settings/mcp-servers/s1/secrets/TOK', method: 'DELETE' },
    { url: '/api/settings/mcp-servers/s1/secrets/TOK/confirm', method: 'POST' },
    { url: '/api/settings/mcp-servers/s1/tool-listing', method: 'POST' },
    { url: '/api/settings/mcp-servers/s1/tool-listings/l1/accept', method: 'POST' },
  ]);
});
