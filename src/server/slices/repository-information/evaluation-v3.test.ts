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
    return answers;
  }
  try {
    const groups = { development, prose, code };
    for (const name of ['development', 'prose', 'code'] as const) {
      const ranks = [];
      for (const [text, path, answer] of groups[name]) {
        const entries = await selections(text!);
        ranks.push(1 + entries.findIndex(entry => entry.path === path && entry.text.includes(answer!)));
      }
      const measured = metrics(ranks);
      expect(measured.top8).toBeGreaterThanOrEqual(baseline[name].top8);
      console.info('Evidence v3', name, measured);
    }
    const negatives = ['how to bake sourdough', 'zzzzzzzz', 'queue_load', 'the and to', ''];
    const partial = ['Add Nimbus sync to the issue importer', 'add nimbus sync to the issue importer',
      'Add `nimbus` sync to the issue importer', 'send notifications to the issue importer'];
    for (const [name, queries] of Object.entries({ negatives, partial })) {
      let returned = 0;
      for (const text of queries) if ((await selections(text)).length) returned++;
      if (name === 'negatives') expect(returned).toBe(0);
      console.info('Evidence v3', name, { returned, total: queries.length });
    }
  } finally { service.stop(); }
});
