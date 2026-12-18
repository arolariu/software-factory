const fields = ['title', 'description', 'labels', 'assignees'] as const;
export type Field = typeof fields[number];
export type Values = { title: string; description: string; labels: string[]; assignees: string[] };
export type EditChange = { before: Values; applied: Values; fields: readonly Field[] };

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
