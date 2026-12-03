import { expect, it } from 'vitest';
import { ApiSchemas } from '../../shared/api/schemas.js';
import { attentionText, pieceStateLabel, pullStatus, reasonText, runStateLabel, usageText, workModeText } from './labels.js';

it('maps every reason code', () => {
  const reasons = {
    RUNS_DISABLED: 'Team runs are turned off for this Factory.',
    NOT_GITHUB_COM: 'Team runs need a repository on github.com.',
    APP_NOT_INSTALLED: "The GitHub App isn't installed on this repository.",
    PERMISSIONS_MISSING: 'The GitHub App needs more permissions on this repository.',
    WRITE_ACCESS_REQUIRED: 'You need write access to this repository.',
    COPILOT_NOT_ASSIGNABLE: "Copilot can't be assigned issues in this repository.",
    COPILOT_ACCOUNT_REQUIRED: 'Connect a Copilot account in Settings.',
    COPILOT_REAUTH_REQUIRED: 'Reconnect your Copilot account in Settings.',
    CLOUD_AGENT_UNAVAILABLE: "This Copilot account can't use the cloud agent.",
    CLOUD_SESSIONS_UNAVAILABLE: "GitHub doesn't let Software Factory start Copilot cloud sessions yet.",
    MODE_DISABLED: "The Factory owner hasn't enabled this work mode.",
    MODELS_UNAVAILABLE: "Copilot models couldn't be loaded.",
    ISSUE_CLOSED: 'The issue is closed.',
    RUN_ALREADY_ACTIVE: 'A run is already active for this issue.',
    PIECE_OF_ACTIVE_RUN: 'This issue is a piece of an active run.',
    PLAN_REVISION_CHANGED: 'The plan changed. Review the new revision.',
    PLAN_DECISION_CLOSED: "This plan can't be decided anymore.",
    ACTION_UNAVAILABLE: "That action isn't available anymore.",
    PIECE_BUSY: "Wait for the piece's current session to finish.",
    REVISION_LIMIT: 'A plan can have at most 3 revisions. Approve or reject this one.',
  };
  expect(Object.fromEntries(Object.keys(reasons).map((code) => [code, reasonText(code)]))).toEqual(reasons);
});

it('falls back to the raw code', () => {
  expect(reasonText('PROVIDER_ERROR')).toBe('Unavailable (PROVIDER_ERROR).');
  expect([runStateLabel('paused'), pieceStateLabel('parked'), runStateLabel('constructor')]).toEqual(['paused', 'parked', 'constructor']);
  expect([workModeText('github_managed'), workModeText('factory_managed'), workModeText('toString')])
    .toEqual(['GitHub-managed', 'Factory-managed', 'toString']);
});

it('says what a run needs and appends its note', () => {
  const attention = {
    PLAN_INVALID: "The planner couldn't produce a valid plan.",
    PLAN_UNCHANGED: "Copilot didn't change the plan. Retry planning to ask again.",
    PLANNING_FAILED: 'Planning failed.',
    PLANNER_WAITING: 'The planner is waiting for you on GitHub.',
    PULL_CLOSED: 'The pull request was closed without merging. Only Stop is left.',
    EFFECT_UNCERTAIN: "Software Factory couldn't confirm a change on GitHub.",
    EFFECT_FAILED: 'GitHub refused a change.',
    PIECES_BLOCKED: 'Every remaining piece needs you.',
    REAUTH_REQUIRED: 'Reconnect to continue this run.',
    ACCESS_LOST: 'Reconnect to continue this run.',
    ACCOUNT_CHANGED: 'Reconnect the account that started this run.',
    ISSUE_GONE: 'The issue no longer exists.',
    REPOSITORY_GONE: 'The repository is no longer available.',
    RUNS_DISABLED: "Team runs, or this run's work mode, are turned off. Turn them on in Settings to continue.",
  };
  expect(Object.fromEntries(Object.keys(attention).map((code) => [code, attentionText(code, null)]))).toEqual(attention);
  expect(attentionText('PLAN_INVALID', 'The plan named piece p9.')).toBe("The planner couldn't produce a valid plan. The plan named piece p9.");
  expect(attentionText('PIECE_BUSY', null)).toBe("Wait for the piece's current session to finish.");
  expect(attentionText('CONNECTION_REMOVED', 'Removed in Settings.')).toBe('Unavailable (CONNECTION_REMOVED). Removed in Settings.');
});

it('reports measured credits apart from the sessions without a measurement', () => {
  expect([
    usageText({ measured: 41.2, unmeasuredSessions: 0 }),
    usageText({ measured: 1, unmeasuredSessions: 1 }),
    usageText({ measured: null, unmeasuredSessions: 3 }),
    usageText({ measured: null, unmeasuredSessions: 1 }),
    usageText({ measured: 0, unmeasuredSessions: 0 }),
    usageText({ measured: 1234.56789, unmeasuredSessions: 2 }),
  ]).toEqual([
    '41.2 credits',
    '1 credit (1 session not measured)',
    'Usage not measured (3 sessions)',
    'Usage not measured (1 session)',
    '0 credits',
    '1,234.57 credits (2 sessions not measured)',
  ]);
});

it('labels every run and piece state in sentence case', () => {
  const runStates = ApiSchemas.runDetail.properties.run.properties.state.enum;
  const pieceStates = ApiSchemas.runDetail.properties.pieces.items.properties.state.enum;
  for (const label of [...runStates.map(runStateLabel), ...pieceStates.map(pieceStateLabel)]) {
    expect(label).toMatch(/^[A-Z][a-z]*(?: [a-z]+)*$/);
  }
  expect([runStateLabel('awaiting_approval'), pieceStateLabel('in_review'), runStateLabel('needs_recovery')])
    .toEqual(['Awaiting your approval', 'In review', 'Needs recovery']);
});

it('describes a pull request status from the run state and attention code', () => {
  expect([
    pullStatus('planning', null),
    pullStatus('awaiting_approval', null),
    pullStatus('working', null),
    pullStatus('ready_for_review', null),
    pullStatus('completed', null),
    pullStatus('needs_attention', 'PULL_CLOSED'),
    pullStatus('needs_attention', 'PLAN_UNCHANGED'),
  ]).toEqual(['Draft', 'Draft', 'Draft', 'Ready for review', 'Merged', 'Closed', 'Draft']);
});
