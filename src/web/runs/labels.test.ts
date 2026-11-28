import { expect, it } from 'vitest';
import { ApiSchemas } from '../../shared/api/schemas.js';
import { pieceStateLabel, reasonText, runStateLabel } from './labels.js';

it('maps every reason code', () => {
  const reasons = {
    RUNS_DISABLED: 'Team runs are turned off for this Factory.',
    REPOSITORY_NOT_ALLOWED: "This repository isn't allowed for team runs.",
    NOT_GITHUB_COM: 'Team runs need a repository on github.com.',
    APP_NOT_INSTALLED: "The GitHub App isn't installed on this repository.",
    PERMISSIONS_MISSING: 'The GitHub App needs more permissions on this repository.',
    WRITE_ACCESS_REQUIRED: 'You need write access to this repository.',
    COPILOT_NOT_ASSIGNABLE: "Copilot can't be assigned issues in this repository.",
    COPILOT_ACCOUNT_REQUIRED: 'Connect a Copilot account in Settings.',
    COPILOT_REAUTH_REQUIRED: 'Reconnect your Copilot account in Settings.',
    CLOUD_AGENT_UNAVAILABLE: "This Copilot account can't use the cloud agent.",
    MODE_DISABLED: "The Factory owner hasn't enabled this work mode.",
    MODELS_UNAVAILABLE: "Copilot models couldn't be loaded.",
    ISSUE_CLOSED: 'The issue is closed.',
    RUN_ALREADY_ACTIVE: 'A run is already active for this issue.',
    PLAN_REVISION_CHANGED: 'The plan changed. Review the new revision.',
    PLAN_DECISION_CLOSED: "This plan can't be decided anymore.",
    ACTION_UNAVAILABLE: "That action isn't available anymore.",
    PIECE_BUSY: "Wait for the piece's current session to finish.",
  };
  expect(Object.fromEntries(Object.keys(reasons).map((code) => [code, reasonText(code)]))).toEqual(reasons);
});

it('falls back to the raw code', () => {
  expect(reasonText('PROVIDER_ERROR')).toBe('Unavailable (PROVIDER_ERROR).');
  expect([runStateLabel('paused'), pieceStateLabel('parked'), runStateLabel('constructor')]).toEqual(['paused', 'parked', 'constructor']);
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
