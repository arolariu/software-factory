import { expect, it } from 'vitest';
import {
  issueActionOptions, issueStatusLabels, labelsWithWorkflowStatus, planIssueAction, workflowStatusFromLabels,
} from './issue-actions.js';

it('declares the seven actions in status and close groups without provider request details', () => {
  expect(issueActionOptions.map(({ id, group }) => [id, group])).toEqual([
    ['backlog', 'status'], ['todo', 'status'], ['in-review', 'status'],
    ['done', 'close'], ['not-planned', 'close'], ['duplicate', 'close'], ['duplicate-of', 'close'],
  ]);
  expect(issueActionOptions.every((option) => !('reason' in option) && !('labelName' in option))).toBe(true);
});

it('maps the active states to mutually exclusive labels', () => {
  expect(Object.values(issueStatusLabels)).toEqual(['status: backlog', 'status: todo', 'status: in-review']);
  const labels = ['bug', ...Object.values(issueStatusLabels)];
  expect(labelsWithWorkflowStatus(labels, 'todo')).toEqual(['bug', 'status: todo']);
  expect(labelsWithWorkflowStatus(['bug', 'Status: Backlog'], 'todo')).toEqual(['bug', 'status: todo']);
  expect(planIssueAction('backlog', '42')).toEqual({
    valid: true, plan: { kind: 'set_status', status: 'backlog', label: 'status: backlog' },
  });
  expect(planIssueAction('todo', '42')).toEqual({
    valid: true, plan: { kind: 'set_status', status: 'todo', label: 'status: todo' },
  });
  expect(planIssueAction('in-review', '42')).toEqual({
    valid: true, plan: { kind: 'set_status', status: 'in-review', label: 'status: in-review' },
  });
});

it('maps close choices to the exact platform reasons', () => {
  expect(planIssueAction('done', '42')).toEqual({
    valid: true, plan: { kind: 'close', reason: 'completed', duplicateOf: null },
  });
  expect(planIssueAction('not-planned', '42')).toEqual({
    valid: true, plan: { kind: 'close', reason: 'not_planned', duplicateOf: null },
  });
  expect(planIssueAction('duplicate', '42')).toEqual({
    valid: true, plan: { kind: 'close', reason: 'duplicate', duplicateOf: null },
  });
  expect(planIssueAction('duplicate-of', '42', '#51')).toEqual({
    valid: true, plan: { kind: 'close', reason: 'duplicate', duplicateOf: 51 },
  });
});

it.each([
  ['', 'DUPLICATE_REFERENCE_REQUIRED'],
  ['   ', 'DUPLICATE_REFERENCE_REQUIRED'],
  ['word', 'DUPLICATE_REFERENCE_INVALID'],
  ['1.5', 'DUPLICATE_REFERENCE_INVALID'],
  ['-1', 'DUPLICATE_REFERENCE_INVALID'],
  ['0', 'DUPLICATE_REFERENCE_INVALID'],
  ['9007199254740992', 'DUPLICATE_REFERENCE_TOO_LARGE'],
])('rejects invalid duplicate reference %j', (reference, error) => {
  expect(planIssueAction('duplicate-of', '42', reference)).toEqual({ valid: false, error });
});

it('accepts a positive issue number or # reference and rejects self references', () => {
  expect(planIssueAction('duplicate-of', '42', ' 51 ')).toEqual({
    valid: true, plan: { kind: 'close', reason: 'duplicate', duplicateOf: 51 },
  });
  expect(planIssueAction('duplicate-of', '42', '#51')).toMatchObject({ valid: true });
  expect(planIssueAction('duplicate-of', '42', '42')).toEqual({
    valid: false, error: 'DUPLICATE_REFERENCE_SELF',
  });
  expect(planIssueAction('duplicate-of', '42', '#42')).toEqual({
    valid: false, error: 'DUPLICATE_REFERENCE_SELF',
  });
});

it('distinguishes a current workflow status, no status, and conflicting labels', () => {
  expect(workflowStatusFromLabels([])).toBeNull();
  expect(workflowStatusFromLabels(['bug', 'status: backlog'])).toBe('backlog');
  expect(workflowStatusFromLabels(['status: todo', 'status: todo'])).toBe('todo');
  expect(workflowStatusFromLabels(['status: backlog', 'status: in-review'])).toBe('conflicting');
  expect(workflowStatusFromLabels(['Status: Todo'])).toBe('todo');
  expect(workflowStatusFromLabels(['Status: Backlog', 'STATUS: IN-REVIEW'])).toBe('conflicting');
  expect(workflowStatusFromLabels(['status: unknown'])).toBeNull();
});
