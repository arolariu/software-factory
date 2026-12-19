import { expect, it } from 'vitest';
import { failureCategoryText, formatDurationMs, passKindText, pullStatus, reasonText, usageText, workModeText } from './labels.js';

it('explains evidence recovery, acceptance boundaries and exactly one owner-requested cycle', () => {
  expect(reasonText('PIECE_DECISION_REQUIRED')).toMatch(/review/i);
  expect(reasonText('PHASE_SCOPE_INVALID')).toMatch(/correct.*recheck/i);
  expect(reasonText('PHASE_DIFF_INCOMPLETE')).toMatch(/verify|verified/i);
  expect(reasonText('UNPUBLISHED')).toMatch(/retry/i);
  expect(reasonText('NATIVE_REVIEW_UNAVAILABLE')).toMatch(/feedback.*recheck/i);
  expect(reasonText('NATIVE_REVIEW_CHANGED')).toMatch(/recheck/i);
  expect(reasonText('EVIDENCE_CHANGED')).toMatch(/recheck/i);
  expect(reasonText('PULL_CHANGED')).toMatch(/review/i);
  expect(reasonText('CHECKS_AWAITING_APPROVAL')).toMatch(/approval/i);
  expect(reasonText('CHECKS_PENDING')).toMatch(/wait/i);
  expect(reasonText('owner_cycle')).toMatch(/owner-requested/i);
  expect(reasonText('unrelated_failures')).toMatch(/start/i);
  expect(passKindText('planner_assignment')).toMatch(/plan/i);
});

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
    PLAN_INCOMPATIBLE: 'This run was approved with an incompatible legacy plan schema. Stop this run and start a new run to replan.',
    VISUAL_EVIDENCE_INVALID: 'Frontend pull request needs before and after screenshots.',
    GIT_UNAVAILABLE: 'Git (2.38 or newer) is not available on the factory host.',
    LOCAL_SESSION_TIMEOUT: 'The local Copilot SDK session timed out.',
    LOCAL_SESSION_INTERRUPTED: 'The local Copilot SDK session was interrupted by a restart.',
    WORKSPACE_ERROR: 'The local run workspace could not be prepared.',
    WORKSPACE_DIVERGED: 'The run branch diverged from the local workspace.',
    FORBIDDEN_PATH_MODIFIED: 'The session modified a protected path (.git or .github/workflows).',
  };
  expect(Object.fromEntries(Object.keys(reasons).map((code) => [code, reasonText(code)]))).toEqual(reasons);
});

it('says when it does not recognize a reason or a work mode, without the raw value', () => {
  expect([reasonText('PROVIDER_ERROR'), reasonText('constructor')])
    .toEqual(['Unavailable · reason not recognized', 'Unavailable · reason not recognized']);
  expect([workModeText('github_managed'), workModeText('factory_managed'), workModeText('byoc'), workModeText('toString')])
    .toEqual(['GitHub-managed', 'Factory-managed', 'BYOC', 'Unknown work mode']);
});

it('maps BYOC precondition and session reason codes', () => {
  expect(reasonText('BYOC_NO_RUNNER')).toContain('Pair a runner');
  expect(reasonText('BYOC_RUNNER_OFFLINE')).toContain('online');
  expect(reasonText('BYOC_RUNNER_NEEDS_COPILOT')).toContain('Approve Copilot');
  expect(reasonText('BYOC_ENGINE_UNAVAILABLE')).toContain('engine');
  expect(reasonText('BYOC_LOADOUT_INVALID')).toContain('loadout');
  expect(reasonText('BYOC_LOCAL_MCP_UNSUPPORTED')).toContain('Local MCP');
  expect(reasonText('BYOC_SESSION_INTERRUPTED')).toContain('interrupted');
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
it('describes a pull request status from the run state and attention code', () => {
  expect([
    pullStatus('planning', null),
    pullStatus('awaiting_approval', null),
    pullStatus('working', null),
    pullStatus('ready_for_review', null, false),
    pullStatus('completed', null),
    pullStatus('needs_attention', 'PULL_CLOSED'),
    pullStatus('needs_attention', 'PLAN_UNCHANGED'),
  ]).toEqual(['Draft', 'Draft', 'Draft', 'Ready for review', 'Merged', 'Closed', 'Draft']);
  expect(pullStatus('ready_for_review', null, true)).toBe('Draft');
  expect(pullStatus('ready_for_review', null, undefined)).toBe('Draft');
});

it('maps local failure categories and hardened session reason codes', () => {
  expect(reasonText('MODEL_UNAVAILABLE')).toContain('model');
  expect(reasonText('LOCAL_SESSION_STALLED')).toContain('stalled');
  expect(failureCategoryText('auth')).toBe('Authentication');
  expect(failureCategoryText('permission_denied')).toBe('Permission denied');
  expect(failureCategoryText('tool_error')).toBe('Tool error');
  expect(failureCategoryText('stalled')).toBe('Stalled');
  expect(failureCategoryText('validation')).toBe('Validation');
  expect(failureCategoryText('unknown')).toBe('Unexpected error');
  expect(failureCategoryText('nonexistent')).toBe('Unexpected error');
  expect(passKindText('planner_initial')).toBe('Initial plan');
  expect(passKindText('custom_pass')).toBe('custom_pass');
  expect(formatDurationMs(null)).toBe('—');
  expect(formatDurationMs(450)).toBe('450ms');
  expect(formatDurationMs(12_000)).toBe('12s');
  expect(formatDurationMs(120_000)).toBe('2m');
  expect(formatDurationMs(125_000)).toBe('2m 5s');
});
