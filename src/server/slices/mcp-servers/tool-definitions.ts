import { createHash } from 'node:crypto';
import { countHiddenCharacters } from '../../core/security/hidden-characters.js';
import { MCP_TOOL_DEFINITION_LIMITS } from './constants.js';
import { isStorableText, ServerInvalid, toolNamePattern } from './format.js';

/** Raw untrusted tool descriptor received from an MCP `tools/list` response. */
export interface ListedToolInput {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean };
}

/** Validated, canonicalized MCP tool definition with RFC 8785 SHA-256 `definitionHash` and hidden-character count. */
export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: unknown;
  readOnly: boolean | null;
  definitionHash: string;
  hiddenCharacters: number;
}

const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => Number(a > b) - Number(a < b);

function nestedDeeperThan(value: unknown, levels: number): boolean {
  const pending: [unknown, number][] = [[value, 1]];
  for (let next = pending.pop(); next; next = pending.pop()) {
    const [item, depth] = next;
    if (typeof item !== 'object' || item === null) continue;
    if (depth > levels) return true;
    for (const child of Object.values(item)) pending.push([child, depth + 1]);
  }
  return false;
}

/**
 * Serializes `value` into deterministic RFC 8785 canonical JSON (UTF-16 code-unit key ordering,
 * omitting `undefined` object properties) so tool definition hashes match across Node and Rust.
 */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const members = Object.entries(value)
      .filter(([, item]) => item !== undefined)
      .sort(byKey);
    return `{${members.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/**
 * Validates and hashes an untrusted {@link ListedToolInput} into a {@link ToolDefinition},
 * throwing {@link ServerInvalid} when name, description, or schema size/depth bounds are violated.
 */
export function toToolDefinition(input: ListedToolInput): ToolDefinition {
  const tool: Partial<ListedToolInput> =
    typeof input === 'object' && input !== null && !Array.isArray(input) ? input : {};
  const { inputSchema = {}, annotations } = tool;
  const name = typeof tool.name === 'string' ? tool.name : '';
  const description = typeof tool.description === 'string' ? tool.description : '';
  const fields: { field: string; code: string }[] = [];
  const report = (field: string, code: string) => fields.push({ field, code });

  if (!isStorableText(name)) report('name', 'TEXT_INVALID');
  else if (!toolNamePattern.test(name)) report('name', 'TOOL_NAME_INVALID');

  if (!isStorableText(description)) report('description', 'TEXT_INVALID');
  else if (description.length > MCP_TOOL_DEFINITION_LIMITS.descriptionLength) report('description', 'TOOL_TOO_LARGE');

  const tooDeep = nestedDeeperThan(inputSchema, MCP_TOOL_DEFINITION_LIMITS.schemaDepth);
  const schema = tooDeep ? '' : canonicalJson(inputSchema);
  if (tooDeep || Buffer.byteLength(schema) > MCP_TOOL_DEFINITION_LIMITS.schemaBytes) {
    report('inputSchema', 'TOOL_TOO_LARGE');
  }
  if (fields.length > 0) throw new ServerInvalid(fields);

  const readOnlyHint = annotations?.readOnlyHint;
  return {
    name,
    description,
    inputSchema,
    readOnly: typeof readOnlyHint === 'boolean' ? readOnlyHint : null,
    definitionHash: createHash('sha256')
      .update(canonicalJson({ name, description, inputSchema }))
      .digest('hex'),
    hiddenCharacters:
      countHiddenCharacters(name) + countHiddenCharacters(description) + countHiddenCharacters(schema),
  };
}

/**
 * Computes sorted `added`, `removed`, and `changed` tool name lists between `previous` and `next`
 * (treating `readOnly` hint changes as changes alongside `definitionHash` diffs).
 */
export function diffTools(
  previous: readonly ToolDefinition[],
  next: readonly ToolDefinition[],
): { added: string[]; removed: string[]; changed: string[] } {
  const before = new Map(previous.map((tool) => [tool.name, tool]));
  const after = new Map(next.map((tool) => [tool.name, tool]));
  const differs = (tool: ToolDefinition, old: ToolDefinition | undefined) =>
    old !== undefined && (old.definitionHash !== tool.definitionHash || old.readOnly !== tool.readOnly);
  return {
    added: [...after.keys()].filter((name) => !before.has(name)).sort(),
    removed: [...before.keys()].filter((name) => !after.has(name)).sort(),
    changed: [...after.values()]
      .filter((tool) => differs(tool, before.get(tool.name)))
      .map(({ name }) => name)
      .sort(),
  };
}
