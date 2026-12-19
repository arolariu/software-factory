import type { IssueDetailDto } from '../../../shared/slices/issues/schemas.js';
import { COMPOSER_DRAFT_BODY_MAX_LENGTH } from './constants.js';

export function draftParts(body: string) {
  let end = COMPOSER_DRAFT_BODY_MAX_LENGTH;
  if (body.length > end && /[\uD800-\uDBFF]/.test(body[end - 1]!) && /[\uDC00-\uDFFF]/.test(body[end]!)) end--;
  return { included: body.slice(0, end), omitted: body.slice(end) };
}

const fields = ['title', 'description', 'labels', 'assignees'] as const;
export type Field = typeof fields[number];
export type Values = { title: string; description: string; labels: string[]; assignees: string[] };
export type EditChange = { before: Values; applied: Values; fields: readonly Field[] };

export function editValues(detail: IssueDetailDto): Values {
  const values: Values = { title: detail.issue.title, description: detail.description.content, labels: [], assignees: [] };
  if (detail.edit.available) for (const field of detail.edit.fields) {
    if (field.name === 'title') values.title = field.value;
    if (field.name === 'description') values.description = field.value.content;
    if (field.name === 'labels') values.labels = [...field.value];
    if (field.name === 'assignees') values.assignees = field.value.map((p) => p.id);
  }
  return values;
}

export function reconcileEdit(original: Values, mine: Values, latest: Values, editable: readonly Field[]) {
  const proposed = { ...latest, labels: [...latest.labels], assignees: [...latest.assignees] };
  const conflicts: Field[] = [], unavailable: Field[] = [];
  for (const field of changedFields(original, mine)) {
    if (!editable.includes(field)) { unavailable.push(field); continue; }
    if (sameField(field, mine, latest)) continue;
    if (!sameField(field, original, latest)) conflicts.push(field);
    else if (field === 'labels' || field === 'assignees') proposed[field] = [...mine[field]];
    else proposed[field] = mine[field];
  }
  return { proposed, conflicts, unavailable };
}

export function sameField(field: Field, a: Values, b: Values): boolean {
  if (field === 'title' || field === 'description') return a[field] === b[field];
  const left = new Set(a[field]), right = new Set(b[field]);
  return left.size === right.size && [...left].every((item) => right.has(item));
}

export function changedFields(a: Values, b: Values): Field[] {
  return fields.filter((field) => !sameField(field, a, b));
}

export function undoConflicts(edit: EditChange, current: Values): Field[] {
  return edit.fields.filter((field) => !sameField(field, current, edit.applied) && !sameField(field, current, edit.before));
}
