import type { InsightsRunDto } from '../../../shared/slices/insights/schemas.js';
import type { InsightsSummary } from './model.js';

type Cell = string | number | null | undefined;

function csvCell(value: Cell): string {
  if (typeof value !== 'string') return String(value ?? '');
  // Repository names, issue titles and models are text, not spreadsheet formulas.
  const text = /^(?:[\t\r\n]|\s*[=+@-])/.test(value) ? `'${value}` : value;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

function csv(rows: Cell[][]) {
  return rows.map((row) => row.map(csvCell).join(',')).join('\r\n') + '\r\n';
}

/** Export the attribution tables, not the individual runs behind the charts. */
export function attributionTables(summary: InsightsSummary) {
  const { range, totals, models, stages, modelStages, attributedStages, costBuckets, repoBreakdown, runtimes, outcomes } = summary;
  return { range, totals, models, stages, modelStages, attributedStages, costBuckets, repoBreakdown, runtimes, outcomes };
}

/** Give each aggregate a dimension and preserve unreported values as empty cells. */
export function summaryToCsv(summary: InsightsSummary): string {
  const rows: Cell[][] = [[
    'range', 'dimension', 'label', 'stage', 'credits', 'runs', 'measured_runs', 'sessions', 'unmeasured_sessions',
    'unmeasured_runs', 'average_credits_per_run', 'premium_requests',
  ]];
  function add(dimension: string, label: string, data: Partial<InsightsSummary['totals']>, stage = '') {
    rows.push([summary.range, dimension, label, stage, data.credits, data.runs, data.measuredRuns, data.sessions,
      data.unmeasuredSessions, data.unmeasuredRuns, data.averageCreditsPerRun, data.premiumRequests]);
  }
  add('total', 'All', summary.totals);
  for (const row of summary.models) add('model', row.model, row);
  for (const row of summary.stages) add('stage', '', row, row.stage);
  for (const row of summary.attributedStages ?? []) add('attributed_stage', '', row, row.stage);
  for (const row of summary.modelStages) add('model_stage', row.model, row, row.stage);
  for (const row of summary.costBuckets) add('cost_bucket', row.label, row);
  for (const row of summary.repoBreakdown ?? []) add('repository', row.repoName, row);
  for (const row of summary.runtimes ?? []) add('runtime', row.workMode, row);
  for (const row of summary.outcomes ?? []) add('outcome', row.state, row);
  return csv(rows);
}

/** Describe only the rows in the download, without exposing the snapshot cursor. */
export function exportCoverage(partial: boolean) {
  return partial ? 'loaded_rows_only' : 'all_matching_rows';
}

/** Preserve the distinct selected contribution, reporting window and whole-run amounts. */
export function runsToCsv(runs: readonly InsightsRunDto[], partial: boolean): string {
  return csv([
    ['coverage', 'run_id', 'repository', 'issue', 'title', 'state', 'runtime', 'selected_credits', 'range_credits',
      'whole_run_credits', 'selected_sessions', 'range_sessions', 'whole_run_sessions', 'selected_unmeasured_sessions',
      'range_unmeasured_sessions', 'whole_run_unmeasured_sessions', 'models', 'stages', 'updated_at'],
    ...runs.map((run) => [exportCoverage(partial), run.runId, run.repoName, run.workItemKey, run.title, run.state, run.workMode,
      run.selection.credits, run.credits, run.wholeRun.credits, run.selection.sessions, run.sessions, run.wholeRun.sessions,
      run.selection.unmeasuredSessions, run.unmeasuredSessions, run.wholeRun.unmeasuredSessions,
      run.models.join(', '), run.stages.join(', '), run.updatedAt]),
  ]);
}
