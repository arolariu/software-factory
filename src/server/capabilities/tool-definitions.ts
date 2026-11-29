import { createHash } from 'node:crypto';
import { countHiddenCharacters } from './hidden-characters.js';
import { ServerInvalid, toolNamePattern } from './mcp-format.js';

export interface ListedToolInput {
  name: string;
  description?: string;
  inputSchema?: unknown;
  annotations?: { readOnlyHint?: boolean };
}

export interface ToolDefinition {
  name: string;
  description: string;
  inputSchema: unknown;
  readOnly: boolean | null;
  definitionHash: string;
  hiddenCharacters: number;
}

const toolLimits = { schemaBytes: 65_536, descriptionLength: 8_192 } as const;

const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => Number(a > b) - Number(a < b);

// Sorts object keys by UTF-16 code units at every depth, and leaves out what JSON.stringify leaves out. For JSON data
// this is the RFC 8785 form, so a runner can reproduce a definition hash.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const members = Object.entries(value).filter(([, item]) => item !== undefined).sort(byKey);
    return `{${members.map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`).join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

// A listing is untrusted, so a description or read-only hint of the wrong type counts as absent.
export function toToolDefinition(input: ListedToolInput): ToolDefinition {
  const { name, inputSchema = {}, annotations } = input;
  const description = typeof input.description === 'string' ? input.description : '';
  const schema = canonicalJson(inputSchema);
  const fields: { field: string; code: string }[] = [];
  if (typeof name !== 'string' || !toolNamePattern.test(name)) fields.push({ field: 'name', code: 'TOOL_NAME_INVALID' });
  if (description.length > toolLimits.descriptionLength) fields.push({ field: 'description', code: 'TOOL_TOO_LARGE' });
  if (Buffer.byteLength(schema) > toolLimits.schemaBytes) fields.push({ field: 'inputSchema', code: 'TOOL_TOO_LARGE' });
  if (fields.length > 0) throw new ServerInvalid(fields);
  const readOnlyHint = annotations?.readOnlyHint;
  return {
    name,
    description,
    inputSchema,
    readOnly: typeof readOnlyHint === 'boolean' ? readOnlyHint : null,
    definitionHash: createHash('sha256').update(canonicalJson({ name, description, inputSchema })).digest('hex'),
    // Everything here reaches the model, nested schema descriptions included.
    hiddenCharacters: countHiddenCharacters(name) + countHiddenCharacters(description) + countHiddenCharacters(schema),
  };
}

export function diffTools(
  previous: readonly ToolDefinition[],
  next: readonly ToolDefinition[],
): { added: string[]; removed: string[]; changed: string[] } {
  const before = new Map(previous.map((tool) => [tool.name, tool.definitionHash]));
  const after = new Map(next.map((tool) => [tool.name, tool.definitionHash]));
  return {
    added: [...after.keys()].filter((name) => !before.has(name)).sort(),
    removed: [...before.keys()].filter((name) => !after.has(name)).sort(),
    changed: [...after].filter(([name, hash]) => before.has(name) && before.get(name) !== hash).map(([name]) => name).sort(),
  };
}
