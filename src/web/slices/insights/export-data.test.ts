import { expect, it } from 'vitest';
import { runsToCsv } from './export-data.js';
import type { InsightsRunDto } from '../../../shared/slices/insights/schemas.js';

const run: InsightsRunDto = {
  runId: 'run-1', repoId: 'repo-1', repoName: 'demo', workItemKey: '42', title: 'Fix "size", then\nalign',
  issueUrl: 'https://github.com/example/demo/issues/42', state: 'completed', credits: 4, premiumRequests: null,
  unmeasuredSessions: 1, models: ['model-a'], stages: ['review'], updatedAt: '2026-12-01T10:00:00.000Z',
  selection: { credits: 0, sessions: 1, unmeasuredSessions: 0, byModelStage: [] },
  wholeRun: { credits: 8, sessions: 4, unmeasuredSessions: 1 },
};

it('escapes multiline titles and preserves selected, range and whole-run amounts in partial exports', () => {
  const csv = runsToCsv([run], true);
  expect(csv).toContain('loaded_rows_only');
  expect(csv).toContain('"Fix ""size"", then\nalign"');
  expect(csv).toContain('selected_credits,range_credits,whole_run_credits');
  expect(csv).toContain(',0,4,8,');
});

it('keeps formula-like text inert and distinguishes missing measurements from a measured zero', () => {
  const csv = runsToCsv([{ ...run, title: ' =2+1', credits: null }], false);
  expect(csv).toContain("' =2+1");
  expect(csv).toContain(',0,,8,');
  expect(csv).not.toContain('loaded_rows_only');
});
