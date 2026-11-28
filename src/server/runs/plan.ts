import Type from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../shared/api/schemas.js';
import { runLimits, type Plan, type PlanPiece } from './types.js';

export type PlanProblem = 'NO_PLAN_BLOCK' | 'PLAN_TOO_LARGE' | 'PLAN_JSON_INVALID' | 'PLAN_SCHEMA_INVALID' | 'PLAN_PIECE_COUNT'
  | 'PLAN_DEPENDENCY_INVALID' | 'PLAN_CYCLE' | 'SUMMARY_MISSING' | 'SUMMARY_TOO_LONG';
type PlanResult = { ok: true; plan: Plan } | { ok: false; reason: PlanProblem; summary: string };

const maxBlockBytes = 32_768;
const openingFence = /^[ \t]*```json[ \t]*$/gm;
const closingFence = /^[ \t]*`{3,}[ \t]*$/m;
const bounded = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const planBlock = strictObject({
  pieces: Type.Array(strictObject({
    id: Type.String({ pattern: '^[a-z][a-z0-9-]{0,31}$' }),
    title: bounded(120),
    scope: bounded(2_000),
    acceptanceChecks: Type.Array(bounded(300), { minItems: 1, maxItems: 8 }),
    dependsOn: Type.Array(Type.String()),
  })),
});
const summaryText = bounded(4_000);

// The block opens at the last ```json fence, which must be closed.
export function lastJsonBlock(text: string): { before: string; json: string } | null {
  const opening = [...text.matchAll(openingFence)].at(-1);
  if (!opening) return null;
  const rest = text.slice(opening.index + opening[0].length);
  const closing = closingFence.exec(rest);
  if (!closing) return null;
  return { before: text.slice(0, opening.index), json: rest.slice(0, closing.index).replace(/^\r?\n/, '').replace(/\r?\n$/, '') };
}

function hasCycle(pieces: readonly PlanPiece[]) {
  const settled = new Set<string>();
  for (let pass = 0; pass < pieces.length; pass += 1) {
    for (const piece of pieces) if (piece.dependsOn.every((id) => settled.has(id))) settled.add(piece.id);
  }
  return settled.size < pieces.length;
}

export function parsePlan(text: string): PlanResult {
  const block = lastJsonBlock(text);
  if (!block) return { ok: false, reason: 'NO_PLAN_BLOCK', summary: text.trim() };
  const summary = block.before.trim();
  const fail = (reason: PlanProblem): PlanResult => ({ ok: false, reason, summary });
  if (Buffer.byteLength(block.json) > maxBlockBytes) return fail('PLAN_TOO_LARGE');
  let value: unknown;
  try {
    value = JSON.parse(block.json);
  } catch {
    return fail('PLAN_JSON_INVALID');
  }
  if (!Value.Check(planBlock, value)) return fail('PLAN_SCHEMA_INVALID');
  const { pieces } = value;
  const ids = new Set(pieces.map((piece) => piece.id));
  if (ids.size < pieces.length) return fail('PLAN_SCHEMA_INVALID');
  if (pieces.length < 1 || pieces.length > runLimits.maxPieces) return fail('PLAN_PIECE_COUNT');
  const validDependencies = pieces.every(({ id, dependsOn }) =>
    new Set(dependsOn).size === dependsOn.length && dependsOn.every((other) => other !== id && ids.has(other)));
  if (!validDependencies) return fail('PLAN_DEPENDENCY_INVALID');
  if (hasCycle(pieces)) return fail('PLAN_CYCLE');
  if (summary === '') return fail('SUMMARY_MISSING');
  if (!Value.Check(summaryText, summary)) return fail('SUMMARY_TOO_LONG');
  return { ok: true, plan: { summary, pieces } };
}
