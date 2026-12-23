import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../../shared/core/schemas.js';
import { MAX_JSON_BLOCK_BYTES } from './constants.js';
import { lastJsonBlock } from './instructions/primitives.js';
import { runLimits } from './types.js';

export { lastJsonBlock } from './instructions/primitives.js';
export type { PlanDocumentProblem } from './instructions/plan-v2.js';

export type PlanProblem = 'NO_PLAN_BLOCK' | 'PLAN_TOO_LARGE' | 'PLAN_JSON_INVALID' | 'PLAN_SCHEMA_INVALID' | 'PLAN_PIECE_COUNT'
  | 'PLAN_DEPENDENCY_INVALID' | 'PLAN_CYCLE' | 'SUMMARY_MISSING' | 'SUMMARY_TOO_LONG';
type PlanResult = { ok: true; plan: { summary: string; pieces: ReplyPiece[] } } | { ok: false; reason: PlanProblem; summary: string };

const bounded = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const summaryText = bounded(4_000);
const pieceList = Type.Array(strictObject({
  id: Type.String({ pattern: '^[a-z][a-z0-9-]{0,31}$' }),
  title: bounded(120),
  scope: bounded(2_000),
  acceptanceChecks: Type.Array(bounded(300), { minItems: 1, maxItems: 8 }),
  dependsOn: Type.Array(Type.String()),
}));
/** The keys a planner's reply gives each piece. */
export type ReplyPiece = Static<typeof pieceList>[number];
// A planner's reply puts its summary before the block.
const replyBlock = strictObject({ pieces: pieceList });

function hasCycle(pieces: readonly ReplyPiece[]) {
  const settled = new Set<string>();
  for (let pass = 0; pass < pieces.length; pass += 1) {
    for (const piece of pieces) if (piece.dependsOn.every((id) => settled.has(id))) settled.add(piece.id);
  }
  return settled.size < pieces.length;
}

// A plan block's JSON within the size limit, matching its schema, with pieces that fit together.
function readBlock(json: string): { ok: true; block: Static<typeof replyBlock> } | { ok: false; reason: PlanProblem } {
  const fail = (reason: PlanProblem) => ({ ok: false, reason }) as const;
  if (Buffer.byteLength(json) > MAX_JSON_BLOCK_BYTES) return fail('PLAN_TOO_LARGE');
  let value: unknown;
  try {
    value = JSON.parse(json);
  } catch {
    return fail('PLAN_JSON_INVALID');
  }
  if (!Value.Check(replyBlock, value)) return fail('PLAN_SCHEMA_INVALID');
  const { pieces } = value;
  const ids = new Set(pieces.map((piece) => piece.id));
  if (ids.size < pieces.length) return fail('PLAN_SCHEMA_INVALID');
  if (pieces.length < 1 || pieces.length > runLimits.maxPieces) return fail('PLAN_PIECE_COUNT');
  const validDependencies = pieces.every(({ id, dependsOn }) =>
    new Set(dependsOn).size === dependsOn.length && dependsOn.every((other) => other !== id && ids.has(other)));
  if (!validDependencies) return fail('PLAN_DEPENDENCY_INVALID');
  if (hasCycle(pieces)) return fail('PLAN_CYCLE');
  return { ok: true, block: value };
}

/** Parses and validates a planner reply containing prose summary plus a trailing JSON plan block. */
export function parsePlan(text: string): PlanResult {
  const block = lastJsonBlock(text);
  if (!block) return { ok: false, reason: 'NO_PLAN_BLOCK', summary: text.trim() };
  const summary = block.before.trim();
  const fail = (reason: PlanProblem): PlanResult => ({ ok: false, reason, summary });
  const read = readBlock(block.json);
  if (!read.ok) return fail(read.reason);
  if (summary === '') return fail('SUMMARY_MISSING');
  if (!Value.Check(summaryText, summary)) return fail('SUMMARY_TOO_LONG');
  return { ok: true, plan: { summary, pieces: read.block.pieces } };
}
