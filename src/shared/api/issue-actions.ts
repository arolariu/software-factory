export const issueWorkflowStatuses = ['backlog', 'todo', 'in-review'] as const;
export type IssueWorkflowStatus = (typeof issueWorkflowStatuses)[number];
export type IssueWorkflowState = IssueWorkflowStatus | 'conflicting' | null;

export const directIssueActionIds = ['backlog', 'todo', 'in-review', 'done', 'not-planned', 'duplicate'] as const;
export const issueActionOptions = [
  { id: 'backlog', group: 'status', label: 'Backlog' },
  { id: 'todo', group: 'status', label: 'Todo' },
  { id: 'in-review', group: 'status', label: 'In review' },
  { id: 'done', group: 'close', label: 'Done' },
  { id: 'not-planned', group: 'close', label: 'Not planned' },
  { id: 'duplicate', group: 'close', label: 'Duplicate' },
  { id: 'duplicate-of', group: 'close', label: 'Duplicate of #' },
] as const;
export type IssueActionId = (typeof issueActionOptions)[number]['id'];

export const issueStatusLabels = {
  backlog: 'status: backlog',
  todo: 'status: todo',
  'in-review': 'status: in-review',
} as const satisfies Record<IssueWorkflowStatus, string>;

const statusByLabel = new Map<string, IssueWorkflowStatus>(
  Object.entries(issueStatusLabels).map(([status, label]) => [
    label.toLocaleLowerCase(), status as IssueWorkflowStatus,
  ]),
);
const reservedLabels = new Set(statusByLabel.keys());

export type IssueCloseReason = 'completed' | 'not_planned' | 'duplicate';
export type IssueActionPlan =
  | { kind: 'set_status'; status: IssueWorkflowStatus; label: string }
  | { kind: 'close'; reason: IssueCloseReason; duplicateOf: number | null };

export type DuplicateReferenceError =
  | 'DUPLICATE_REFERENCE_REQUIRED'
  | 'DUPLICATE_REFERENCE_INVALID'
  | 'DUPLICATE_REFERENCE_TOO_LARGE'
  | 'DUPLICATE_REFERENCE_SELF';
export type IssueActionPlanningResult =
  | { valid: true; plan: IssueActionPlan }
  | { valid: false; error: DuplicateReferenceError };

export function workflowStatusFromLabels(labels: readonly string[]): IssueWorkflowState {
  const statuses = new Set(labels.flatMap((label) => {
    const status = statusByLabel.get(label.toLocaleLowerCase());
    return status === undefined ? [] : [status];
  }));
  if (statuses.size === 0) return null;
  if (statuses.size > 1) return 'conflicting';
  return statuses.values().next().value as IssueWorkflowStatus;
}

export function labelsWithWorkflowStatus(labels: readonly string[], status: IssueWorkflowStatus): string[] {
  return [...labels.filter((label) => !reservedLabels.has(label.toLocaleLowerCase())), issueStatusLabels[status]];
}

export function planIssueAction(action: IssueActionId, sourceKey: string, duplicateReference?: string):
  IssueActionPlanningResult {
  if (issueWorkflowStatuses.some((status) => status === action)) {
    const status = action as IssueWorkflowStatus;
    return { valid: true, plan: { kind: 'set_status', status, label: issueStatusLabels[status] } };
  }
  if (action !== 'duplicate-of') {
    const reason = action === 'done' ? 'completed' : action === 'not-planned' ? 'not_planned' : 'duplicate';
    return { valid: true, plan: { kind: 'close', reason, duplicateOf: null } };
  }
  const reference = duplicateReference?.trim() ?? '';
  if (reference === '') return { valid: false, error: 'DUPLICATE_REFERENCE_REQUIRED' };
  if (!/^#?[0-9]+$/.test(reference)) return { valid: false, error: 'DUPLICATE_REFERENCE_INVALID' };
  const issueNumber = Number(reference.replace(/^#/, ''));
  if (!Number.isSafeInteger(issueNumber)) return { valid: false, error: 'DUPLICATE_REFERENCE_TOO_LARGE' };
  if (issueNumber <= 0) return { valid: false, error: 'DUPLICATE_REFERENCE_INVALID' };
  if (String(issueNumber) === sourceKey) return { valid: false, error: 'DUPLICATE_REFERENCE_SELF' };
  return { valid: true, plan: { kind: 'close', reason: 'duplicate', duplicateOf: issueNumber } };
}
