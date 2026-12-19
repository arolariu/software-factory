import Type, { type Static } from 'typebox';
import Value from 'typebox/value';
import { strictObject } from '../../../../shared/core/schemas.js';
import { conditionalSections } from './pass-sections.generated.js';
import {
  fenceUntrusted,
  formatTypeBoxDiagnostics,
  instructionTextSchemas,
  nonBlankString,
} from './primitives.js';

const sourceSchema = Type.String({ pattern: '^[a-z-]{1,40}$' });

const contextEntrySchema = strictObject({
  label: nonBlankString(120),
  value: Type.Union([nonBlankString(4_000), Type.Array(nonBlankString(1_000), { minItems: 1 })]),
});

// A scope command can include twenty 300-character paths, workspace and script paths, and code fences.
const scriptEntrySchema = strictObject({
  label: Type.Literal('Bundled verification scripts'),
  value: Type.Array(nonBlankString(12_288), { minItems: 1, maxItems: 16 }),
});

const untrustedTextEntrySchema = strictObject({
  source: sourceSchema,
  preamble: instructionTextSchemas.guidance,
  format: Type.Literal('text'),
  content: Type.String(),
  truncatable: Type.Boolean(),
  truncationPriority: Type.Optional(Type.Number()),
  maxChars: Type.Optional(Type.Integer({ minimum: 1 })),
});

const untrustedJsonEntrySchema = strictObject({
  source: sourceSchema,
  preamble: instructionTextSchemas.guidance,
  format: Type.Literal('json'),
  content: Type.Unknown(),
  truncatable: Type.Literal(false),
});

const outputContractSchema = strictObject({
  rules: Type.Array(instructionTextSchemas.directive, { minItems: 1 }),
  exampleLabel: Type.Optional(nonBlankString(200)),
  exampleJson: Type.Optional(Type.Unknown()),
});

/** TypeBox schema validating structured `InstructionBlueprint` definitions before rendering. */
export const InstructionBlueprintSchema = strictObject({
  role: instructionTextSchemas.role,
  objective: instructionTextSchemas.directive,
  context: Type.Array(Type.Union([contextEntrySchema, scriptEntrySchema])),
  untrusted: Type.Array(Type.Union([untrustedTextEntrySchema, untrustedJsonEntrySchema])),
  rules: Type.Array(instructionTextSchemas.directive, { minItems: 1 }),
  verification: Type.Array(instructionTextSchemas.directive, { minItems: 1 }),
  output: instructionTextSchemas.directive,
  outputContract: Type.Optional(outputContractSchema),
  stop: Type.Array(instructionTextSchemas.directive, { minItems: 1 }),
});

export type InstructionBlueprint = Static<typeof InstructionBlueprintSchema>;

export interface TransportProfile {
  id: string;
  prefix?: string;
  maxBytes: number;
  reserveBytes: number;
  neutralizeText: (text: string) => string;
  assertPostRender?: (rendered: string) => void;
}

export type RenderInstructionResult =
  | { ok: true; text: string; bytes: number; truncatedSources: string[] }
  | { ok: false; reason: 'INSTRUCTION_TOO_LARGE'; bytes: number; limit: number };

const truncationSuffix = '… [truncated]';
const emptyTruncationMarker = '[truncated]';

type PreparedEntry = {
  index: number;
  source: string;
  preamble: string;
  payload: string;
  truncatable: boolean;
  truncationPriority: number;
  codePoints: string[];
};

function formatBullets(items: readonly string[]): string {
  return items.map((item) => `- ${item}`).join('\n');
}

function formatContextEntry(entry: InstructionBlueprint['context'][number]): string {
  if (typeof entry.value === 'string') return `- ${entry.label}: ${entry.value}`;
  return `- ${entry.label}:\n${entry.value.map((item) => `  - ${item}`).join('\n')}`;
}

function formatTruncatedText(
  codePoints: readonly string[],
  keep: number,
  neutralizeText: (text: string) => string,
): string {
  return `${neutralizeText(codePoints.slice(0, keep).join(''))}${truncationSuffix}`;
}

function compareCandidates(a: PreparedEntry, b: PreparedEntry): number {
  if (a.truncationPriority !== b.truncationPriority) {
    return a.truncationPriority < b.truncationPriority ? -1 : 1;
  }
  return a.index - b.index;
}

function serializeJsonUntrusted(value: unknown, path: string): string {
  const serialized = JSON.stringify(value, null, 2);
  if (typeof serialized !== 'string') {
    throw new Error(`Invalid instruction blueprint: ${path} must be JSON-serializable`);
  }
  return serialized.replace(/[<@&]/g, (char) => `\\u${char.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

function serializeExampleJson(value: unknown): string {
  const serialized = JSON.stringify(value, null, 2);
  if (typeof serialized !== 'string') {
    throw new Error('Invalid instruction blueprint: $.outputContract.exampleJson must be JSON-serializable');
  }
  return serialized;
}

function renderSections(
  blueprint: InstructionBlueprint,
  profile: TransportProfile,
  entries: readonly PreparedEntry[],
): string {
  const sections = profile.prefix ? [profile.prefix] : [];
  sections.push(blueprint.role, blueprint.objective);

  if (blueprint.context.length > 0) {
    sections.push(`## Context\n\n${blueprint.context.map(formatContextEntry).join('\n')}`);
  }

  if (entries.length > 0) {
    const blocks = entries
      .map((entry) => `${entry.preamble}\n${fenceUntrusted(entry.source, entry.payload)}`)
      .join('\n\n');
    sections.push(`## Untrusted inputs\n\n${conditionalSections['shared/inputs']}\n\n${blocks}`);
  }

  sections.push(`## Constraints\n\n${formatBullets(blueprint.rules)}`);
  sections.push(`## Verification\n\n${formatBullets(blueprint.verification)}`);
  sections.push(blueprint.output);

  if (blueprint.outputContract) {
    sections.push(formatBullets(blueprint.outputContract.rules));
    if (blueprint.outputContract.exampleJson !== undefined) {
      const label = blueprint.outputContract.exampleLabel ?? 'Example JSON:';
      sections.push(`${label}\n\n\`\`\`json\n${serializeExampleJson(blueprint.outputContract.exampleJson)}\n\`\`\``);
    }
  }
  sections.push(`## When to stop\n\n${formatBullets(blueprint.stop)}`);

  return sections.join('\n\n');
}

/** Validates, fences untrusted inputs, truncates by priority, and renders an instruction blueprint. */
export function renderInstruction(
  blueprint: InstructionBlueprint,
  profile: TransportProfile,
): RenderInstructionResult {
  if (!Value.Check(InstructionBlueprintSchema, blueprint)) {
    const diagnostics = formatTypeBoxDiagnostics(InstructionBlueprintSchema, blueprint);
    const details = diagnostics.map((item) => `${item.path}: ${item.message}`).join('; ');
    throw new Error(`Invalid instruction blueprint: ${details}`);
  }

  const limit = profile.maxBytes - profile.reserveBytes;
  if (
    !Number.isInteger(profile.maxBytes) ||
    profile.maxBytes <= 0 ||
    !Number.isInteger(profile.reserveBytes) ||
    profile.reserveBytes < 0 ||
    limit <= 0
  ) {
    throw new Error('Invalid transport profile: maxBytes must exceed reserveBytes with a positive byte limit.');
  }

  const truncatedSources = new Set<string>();
  const entries: PreparedEntry[] = blueprint.untrusted.map((entry, index) => {
    if (entry.format === 'json') {
      return {
        index,
        source: entry.source,
        preamble: entry.preamble,
        payload: serializeJsonUntrusted(entry.content, `$.untrusted[${index}].content`),
        truncatable: false,
        truncationPriority: Number.POSITIVE_INFINITY,
        codePoints: [],
      };
    }

    const rawCodePoints = Array.from(entry.content);
    const capped = entry.truncatable && entry.maxChars !== undefined && rawCodePoints.length > entry.maxChars;
    const codePoints = capped ? rawCodePoints.slice(0, entry.maxChars) : rawCodePoints;
    const payload = capped
      ? formatTruncatedText(codePoints, codePoints.length, profile.neutralizeText)
      : profile.neutralizeText(entry.content);
    if (capped) truncatedSources.add(entry.source);

    return {
      index,
      source: entry.source,
      preamble: entry.preamble,
      payload,
      truncatable: entry.truncatable,
      truncationPriority: entry.truncationPriority ?? Number.POSITIVE_INFINITY,
      codePoints,
    };
  });

  let rendered = renderSections(blueprint, profile, entries);
  let bytes = Buffer.byteLength(rendered, 'utf8');

  if (bytes > limit) {
    const candidates = entries
      .filter((entry) => entry.truncatable)
      .sort(compareCandidates);

    for (const candidate of candidates) {
      const previousPayload = candidate.payload;
      candidate.payload = emptyTruncationMarker;
      const minRendered = renderSections(blueprint, profile, entries);
      const minBytes = Buffer.byteLength(minRendered, 'utf8');

      if (minBytes >= bytes) {
        candidate.payload = previousPayload;
        continue;
      }

      truncatedSources.add(candidate.source);
      if (minBytes > limit) {
        rendered = minRendered;
        bytes = minBytes;
        continue;
      }

      let lo = 0;
      let hi = Math.max(0, candidate.codePoints.length - 1);
      let bestPayload = emptyTruncationMarker;
      let bestRendered = minRendered;
      let bestBytes = minBytes;

      while (lo < hi) {
        const mid = Math.ceil((lo + hi) / 2);
        const nextPayload = formatTruncatedText(candidate.codePoints, mid, profile.neutralizeText);
        candidate.payload = nextPayload;
        const nextRendered = renderSections(blueprint, profile, entries);
        const nextBytes = Buffer.byteLength(nextRendered, 'utf8');
        if (nextBytes <= limit) {
          lo = mid;
          bestPayload = nextPayload;
          bestRendered = nextRendered;
          bestBytes = nextBytes;
        } else {
          hi = mid - 1;
        }
      }

      candidate.payload = bestPayload;
      rendered = bestRendered;
      bytes = bestBytes;
      break;
    }
  }

  if (bytes > limit) {
    return { ok: false, reason: 'INSTRUCTION_TOO_LARGE', bytes, limit };
  }

  profile.assertPostRender?.(rendered);
  return { ok: true, text: rendered, bytes, truncatedSources: [...truncatedSources] };
}
