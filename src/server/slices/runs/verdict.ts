import Type from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../../shared/core/schemas.js';
import { MAX_JSON_BLOCK_BYTES } from './constants.js';
import { lastJsonBlock } from './instructions/primitives.js';
import type { Verdict } from './types.js';

/** The keys a reviewer's reply gives its verdict. */
export type ReplyVerdict = Pick<Verdict, 'verdict' | 'findings'>;
export type VerdictProblem = 'NO_VERDICT_BLOCK' | 'VERDICT_TOO_LARGE' | 'VERDICT_JSON_INVALID' | 'VERDICT_SCHEMA_INVALID';

const bounded = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const verdictBlock = strictObject({
  verdict: Type.Enum(['approve', 'changes_requested']),
  findings: Type.Array(strictObject({
    severity: Type.Enum(['high', 'medium', 'low']),
    path: bounded(300),
    line: Type.Optional(Type.Integer({ minimum: 1 })),
    summary: bounded(500),
    suggestion: bounded(1_000),
  }), { maxItems: 20 }),
});

/** Parses and validates a reviewer reply containing a trailing JSON verdict block. */
export function parseVerdict(text: string): { ok: true; verdict: ReplyVerdict } | { ok: false; reason: VerdictProblem } {
  const block = lastJsonBlock(text);
  if (!block) return { ok: false, reason: 'NO_VERDICT_BLOCK' };
  if (Buffer.byteLength(block.json) > MAX_JSON_BLOCK_BYTES) return { ok: false, reason: 'VERDICT_TOO_LARGE' };
  let value: unknown;
  try {
    value = JSON.parse(block.json);
  } catch {
    return { ok: false, reason: 'VERDICT_JSON_INVALID' };
  }
  return Value.Check(verdictBlock, value) ? { ok: true, verdict: value } : { ok: false, reason: 'VERDICT_SCHEMA_INVALID' };
}
