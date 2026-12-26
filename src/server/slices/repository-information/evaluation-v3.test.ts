import { expect, it } from 'vitest';
import { evaluationFixture } from './evaluation.test-helper.js';

const texts = new Map([
  ['docs/work.md', `# Stop runs
Choose Stop to end an active run. The remote task may continue.
# Upload cancellation
Cancel a running file upload without affecting other transfers.
# Issue importer
The issue importer reads tickets from the import queue.
# Notifications
Send notifications to ExampleDesk after a build.
# Storage
Restore an archive from a backup folder.
# Queue
Pause the import queue to inspect pending tickets.`],
  ['docs/handbook.md', `# Export schedules
Export a schedule from the calendar in CSV format.
# Keyboard shortcuts
Press Escape to dismiss the command palette.
# Reconnect
Reconnect the local repository after moving its checkout.
# Quotas
An exhausted credit balance pauses the discussion.
# Review
Approve the release checklist before deploying a package.
# Search
Find archived tickets using the search panel.`],
  ['src/tasks.ts', `export function cancelFileUpload() {}
export function stopRun() {}
export function startRunningTask() {}
export function cancelRunningTransfer() {}
export function importIssues() {}
export function openImportQueue() {}
export function restoreArchive() {}
export function load_queue() {}`],
  ['src/calendar.ts', `export function exportSchedule() {}
export function dismissCommandPalette() {}
export function reconnectLocalRepository() {}
export function checkCreditBalance() {}
export function approveReleaseChecklist() {}
export function searchArchivedTickets() {}`],
]);

// Frozen before changing the reader (3350e47ed). That reader abstained on 5/5
// negatives and returned hits on 2/4 partials, without any support labels.
const baseline = {
  development: { first: 3, top3: 5, top8: 5, mrr: 0.7667 },
  prose: { first: 6, top3: 6, top8: 6, mrr: 1 },
  code: { first: 0, top3: 5, top8: 6, mrr: 0.4306 },
};
const development = [
  ['how do I cancel a running task?', 'docs/work.md', 'remote task may continue'],
  ['how do I stop a running task?', 'docs/work.md', 'remote task may continue'],
  ['cancel a file upload', 'docs/work.md', 'without affecting other transfers'],
  ['open the import queue', 'src/tasks.ts', 'openImportQueue()'],
  ['restore an archive', 'src/tasks.ts', 'restoreArchive()'],
];
const prose = [
  ['how can I export my calendar schedule?', 'docs/handbook.md', 'CSV format'],
  ['dismiss the command palette', 'docs/handbook.md', 'Press Escape'],
  ['I moved the checkout to another folder and need to reconnect my local repository', 'docs/handbook.md', 'after moving'],
  ['what happens when my credit balance runs out?', 'docs/handbook.md', 'pauses the discussion'],
  ['release checklist', 'docs/handbook.md', 'before deploying'],
  ['where can I find archived tickets?', 'docs/handbook.md', 'search panel'],
];
const code = [
  ['export a schedule', 'src/calendar.ts', 'exportSchedule()'],
  ['dismiss command palette', 'src/calendar.ts', 'dismissCommandPalette()'],
  ['reconnect local repository', 'src/calendar.ts', 'reconnectLocalRepository()'],
  ['check the credit balance', 'src/calendar.ts', 'checkCreditBalance()'],
  ['approve a release checklist', 'src/calendar.ts', 'approveReleaseChecklist()'],
  ['search archived tickets', 'src/calendar.ts', 'searchArchivedTickets()'],
];

function metrics(ranks: number[]) {
  const within = (limit: number) => ranks.filter(rank => rank > 0 && rank <= limit).length;
  return { first: within(1), top3: within(3), top8: within(8),
    mrr: ranks.reduce((sum, rank) => sum + (rank ? 1 / rank : 0), 0) / ranks.length };
}

it('counts answer-bearing selections and misses', () => {
  expect(metrics([1, 2, 0, 8])).toEqual({ first: 1, top3: 2, top8: 3, mrr: 0.40625 });
});

it('compares v3 answer ranks using only resolved evidence at the pinned revision', async () => {
  const { service, index, owner, connectionId } = await evaluationFixture(texts);
  const signal = new AbortController().signal;
  const status = await index();
  expect(status.state).toBe('current');
  async function selections(text: string) {
    const result = await service.search(owner, connectionId, { text }, signal);
    expect(result.snapshot).not.toBeNull();
    expect(result.hits.length).toBeLessThanOrEqual(8);
    const answers = [];
    for (const hit of result.hits) {
      const entry = await service.resolve(owner, connectionId, { snapshot: result.snapshot!, id: hit.id }, signal);
      expect(entry).toMatchObject({ path: hit.path, start: hit.start, end: hit.end, commit: status.source!.commit });
      const span = Buffer.from(texts.get(hit.path)!).subarray(hit.start, hit.end).toString();
      expect(entry.text).toBe(hit.kind === 'section' ? span : `${span}()`);
      answers.push(entry);
    }
    return { answers, result };
  }
  try {
    const groups = { development, prose, code };
    let improved = false;
    for (const name of ['development', 'prose', 'code'] as const) {
      const ranks = [];
      for (const [text, path, answer] of groups[name]) {
        const { answers } = await selections(text!);
        ranks.push(1 + answers.findIndex(entry => entry.path === path && entry.text.includes(answer!)));
      }
      const measured = metrics(ranks);
      expect(measured.top8).toBeGreaterThanOrEqual(baseline[name].top8);
      if (name !== 'development' && (measured.first > baseline[name].first || measured.top3 > baseline[name].top3)) {
        improved = true;
      }
      console.info('Evidence v3', name, measured);
    }
    expect(improved).toBe(true);
    const negatives = ['how to bake sourdough', 'zzzzzzzz', 'queue_load', 'the and to', ''];
    const partial = ['Add Nimbus sync to the issue importer', 'add nimbus sync to the issue importer',
      'Add `nimbus` sync to the issue importer', 'send notifications to the issue importer'];
    for (const text of negatives) {
      expect((await selections(text)).result).toMatchObject({ support: 'none', hits: [], warning: null, gaps: [] });
    }
    for (const text of partial) {
      const { answers, result } = await selections(text);
      expect(result).toMatchObject({ support: 'related', warning: 'PARTIAL_EVIDENCE', reason: null });
      expect(result.hits.every(hit => hit.support === 'related')).toBe(true);
      expect(answers.some(answer => answer.text.includes('reads tickets'))).toBe(true);
    }
    console.info('Evidence v3', { abstentions: negatives.length, related: partial.length, harmfulDirect: 0 });
  } finally { service.stop(); }
});

it('prefers literal titles before the cap and preserves distinct overloads', async () => {
  const earlier = Array.from({ length: 65 }, (_, i) => `class Handler${i} { sendJson() {} }`);
  const { service, index, owner, connectionId, state } = await evaluationFixture(new Map([
    ['src/api.ts', [...earlier, 'function SendJson() {}', 'function sendJson(i: number) {}',
      'function sendJson(i: string) {}'].join('\n')],
  ]));
  const signal = new AbortController().signal;
  const search = (text: string, limit = 8) => service.search(owner, connectionId, { text, limit }, signal);
  await index();
  try {
    const result = await search('sendJson');
    expect(result.hits.slice(0, 3).map(hit => hit.title)).toEqual(['sendJson', 'sendJson', 'SendJson']);
    expect(result.hits[3]?.title).toMatch(/^Handler\d+\.sendJson$/);
    expect(result.hits).toHaveLength(8);
    expect(new Set(result.hits.map(hit => hit.id)).size).toBe(result.hits.length);
    const { reads, sourceReads } = state;
    expect(await search('sendJson')).toEqual(result);
    for (const title of ['SendJson', 'Handler1.sendJson', 'sendJson']) {
      expect((await search(title, 1)).hits).toMatchObject([{ title, support: 'direct' }]);
    }
    expect((await search('SENDJSON', 100)).hits).toHaveLength(20);
    expect(state).toMatchObject({ reads, sourceReads });
    const signatures = await Promise.all(result.hits.slice(0, 2).map(async hit =>
      (await service.resolve(owner, connectionId, { snapshot: result.snapshot!, id: hit.id }, signal)).text));
    expect(signatures.sort()).toEqual(['sendJson(i: number)', 'sendJson(i: string)']);
  } finally { service.stop(); }
});

it('recovers stopping without conflating uploads or treating aliases as direct support', async () => {
  const noisy = Array.from({ length: 8 }, (_, i) => `# File ${i}\nCancel a running upload to destination ${i}.`);
  const { service, index, owner, connectionId } = await evaluationFixture(new Map([
    ['docs/noise.md', noisy.join('\n')], ...texts,
  ]));
  const signal = new AbortController().signal;
  await index();
  try {
    for (const verb of ['cancel', 'stop']) {
      for (const object of ['task', 'upload']) {
        const text = `How do I ${verb} a running ${object}?`;
        const result = await service.search(owner, connectionId, { text }, signal);
        const target = object === 'task' ? 'remote task may continue' : 'without affecting other transfers';
        const snippets = [];
        for (const hit of result.hits) {
          const entry = await service.resolve(owner, connectionId, { id: hit.id, snapshot: result.snapshot! }, signal);
          if (hit.support === 'direct') expect(entry.text.toLowerCase()).toContain(object);
          if (object === 'task' && verb === 'cancel' && entry.text.includes(target)) expect(hit.support).toBe('related');
          snippets.push(entry.text);
        }
        expect(snippets.some(text => text.includes(target)), `${verb} ${object}`).toBe(true);
      }
    }
  } finally { service.stop(); }
});

it('does not turn unknown integrations into support or guess ambiguous gaps', async () => {
  const { service, index, owner, connectionId } = await evaluationFixture(texts);
  const signal = new AbortController().signal;
  const search = (text: string) => service.search(owner, connectionId, { text }, signal);
  await index();
  try {
    for (const name of ['Nimbus', 'nimbus', 'NIMBUS', 'NiMbUs']) {
      const text = `Add ${name} sync to the issue importer`;
      const result = await search(text);
      expect(result).toMatchObject({ support: 'related', gaps: [{ start: 4, end: 10 }] });
      expect(result.hits.some(hit => hit.support === 'direct')).toBe(false);
      expect((await search(`sync issues with ${name}`)).hits).toEqual([]);
      expect((await search(name)).hits).toEqual([]);
    }
    const quoted = '📦 Add `abc` and `abc` to the issue importer';
    expect((await search(quoted)).gaps).toEqual([{ start: 8, end: 11 }, { start: 18, end: 21 }]);
    for (const text of ['send notifications to the issue importer', 'add multi-region support to the issue importer']) {
      expect(await search(text)).toMatchObject({ support: 'related', warning: 'PARTIAL_EVIDENCE', gaps: [] });
    }
    for (const text of ['issues', 'queue_load', 'calendar.ts', 'importerUnseen']) {
      expect(await search(text)).toMatchObject({ support: 'none', hits: [] });
    }
  } finally { service.stop(); }
});

it('uses only returned evidence to support or identify gaps, including after exclusions', async () => {
  const body = '# Issue importer\nThe issue importer can sync with Nimbus.';
  const { service, index, owner, connectionId } = await evaluationFixture(new Map([
    ['docs/one.md', body], ['docs/copy.md', body], ['docs/two.md', '# Issue importer\nThe issue importer reads tickets.'],
    ['docs/more.md', `${body}\n# Unrelated\nVersions and formats.`],
  ]));
  const signal = new AbortController().signal;
  const text = 'issue importer sync with `Nimbus`';
  const search = (excluded: string[]) => service.search(owner, connectionId, { text, excluded }, signal);
  await index();
  try {
    const all = await search([]);
    expect(all).toMatchObject({ support: 'direct', warning: null, gaps: [] });
    expect.soft(all.hits.map(hit => hit.support).sort()).toEqual(['direct', 'related']);
    const direct = all.hits.find(hit => hit.support === 'direct')!;
    const excluded = [direct.sourceId];
    const partial = await search(excluded);
    expect(partial).toMatchObject({ support: 'related', gaps: [{ start: 26, end: 32 }], hits: [{ path: 'docs/two.md' }] });
    await expect(service.resolve(owner, connectionId, { snapshot: all.snapshot!, id: direct.id, excluded }, signal))
      .rejects.toThrow();
  } finally { service.stop(); }
});

it('requires whole quoted identifiers, not camel-case pieces or stripped punctuation', async () => {
  const { service, index, owner, connectionId } = await evaluationFixture(new Map([
    ['src/sync.ts', 'function ReconcileWriter() {}\nfunction syncIssuesWithAdapter() {}'],
    ['docs/sync.md', '# Format\nUse ReconcileWriter to save files.'],
  ]));
  const signal = new AbortController().signal;
  await index();
  try {
    const search = (text: string, expanded: string[] = []) =>
      service.search(owner, connectionId, { text, expanded }, signal);
    const expanded = await search('`Writer`', ['ReconcileWriter']);
    expect.soft(expanded).toMatchObject({ support: 'related', gaps: [{ start: 1, end: 7 }] });
    expect.soft((await search('sync issues with `$adapter`')).support).not.toBe('direct');
    expect.soft((await search('`Writer`')).hits).toHaveLength(0);
    expect((await search('`ReconcileWriter`')).support).toBe('direct');
  } finally { service.stop(); }
});

it('does not infer a directed relationship from the reverse mapping', async () => {
  const { service, index, owner, connectionId } = await evaluationFixture(new Map([
    ['src/sync.ts', 'function syncIssuesFromNimbusToAtlas() {}'],
    ['docs/sync.md', '# Transfer\nSync issues from Nimbus to Atlas.'],
  ]));
  const signal = new AbortController().signal;
  await index();
  try {
    const search = (text: string) => service.search(owner, connectionId, { text }, signal);
    const reversed = await search('sync issues from Atlas to Nimbus');
    expect(reversed.support).toBe('related');
    expect(reversed.hits.some(hit => hit.support === 'direct')).toBe(false);
    expect((await search('sync issues from Nimbus to Atlas')).support).toBe('direct');
  } finally { service.stop(); }
});

it('does not boost uploads over a relevant run guide when only the action matches', async () => {
  const noise = Array.from({ length: 8 }, (_, i) =>
    `# Upload cancellation\nCancel a running upload to destination ${i}.`);
  const { service, index, owner, connectionId } = await evaluationFixture(new Map([
    ['docs/jobs.md', '# Run control\nChoose Stop to end an active run. The remote task may continue.'],
    ...noise.map((section, i): [string, string] => [`docs/transfer-${i}.md`, section]),
  ]));
  const signal = new AbortController().signal;
  await index();
  try {
    const result = await service.search(owner, connectionId, { text: 'How do I cancel a running task?' }, signal);
    expect(result.hits[0]?.path).toBe('docs/jobs.md');
  } finally { service.stop(); }
});

it('does not fill slots with declarations missing the requested action or object', async () => {
  const { service, index, owner, connectionId } = await evaluationFixture(new Map([
    ['docs/work.md', '# Stop runs\nStop an active run without closing the review.'],
    ['src/controls.ts', 'function cancelUpload() {}\nfunction isRunning() {}\nfunction getTask() {}\nfunction cancelTask() {}'],
  ]));
  await index();
  try {
    const result = await service.search(owner, connectionId, { text: 'How do I cancel a running task?' },
      new AbortController().signal);
    expect(result.hits.map(hit => hit.title).sort()).toEqual(['Stop runs', 'cancelTask']);
  } finally { service.stop(); }
});
