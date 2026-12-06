import Type from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../shared/api/schemas.js';
import { lastJsonBlock } from './plan.js';
import type { Verdict } from './types.js';

export type VerdictProblem = 'NO_VERDICT_BLOCK' | 'VERDICT_TOO_LARGE' | 'VERDICT_JSON_INVALID' | 'VERDICT_SCHEMA_INVALID';

const maxBlockBytes = 32_768;
const bounded = (maxLength: number) => Type.String({ minLength: 1, maxLength });
const verdictBlock = strictObject({
  verdict: Type.Enum(['approve', 'changes_requested']),
  pieceId: Type.Optional(Type.String({ pattern: '^[a-z][a-z0-9-]{0,31}$' })),
  pass: Type.Optional(Type.Integer({ minimum: 1 })),
  passLimitReached: Type.Optional(Type.Boolean()),
  findings: Type.Array(strictObject({
    severity: Type.Enum(['high', 'medium', 'low']),
    path: bounded(300),
    line: Type.Optional(Type.Integer({ minimum: 1 })),
    summary: bounded(500),
    suggestion: bounded(1_000),
    id: Type.Optional(bounded(128)),
    description: Type.Optional(bounded(500)),
    location: Type.Optional(bounded(300)),
    status: Type.Optional(Type.Enum(['addressed', 'unaddressed', 'unknown'])),
  }), { maxItems: 20 }),
});

export function parseVerdict(text: string): { ok: true; verdict: Verdict } | { ok: false; reason: VerdictProblem } {
  const block = lastJsonBlock(text);
  if (!block) return { ok: false, reason: 'NO_VERDICT_BLOCK' };
  if (Buffer.byteLength(block.json) > maxBlockBytes) return { ok: false, reason: 'VERDICT_TOO_LARGE' };
  let value: unknown;
  try {
    value = JSON.parse(block.json);
  } catch {
    return { ok: false, reason: 'VERDICT_JSON_INVALID' };
  }
  if (!Value.Check(verdictBlock, value)) return { ok: false, reason: 'VERDICT_SCHEMA_INVALID' };
  return { ok: true, verdict: normalizeVerdict(value) };
}

export function normalizeVerdict(verdict: Verdict): Verdict {
  return {
    ...verdict,
    findings: verdict.findings.map((finding) => ({ ...finding, status: finding.status ?? 'unknown' })),
  };
}

export function storedVerdict(json: string): Verdict | null {
  if (Buffer.byteLength(json) > maxBlockBytes * 2) return null;
  try {
    const value: unknown = JSON.parse(json);
    return Value.Check(verdictBlock, value) ? normalizeVerdict(value) : null;
  } catch {
    return null;
  }
}
