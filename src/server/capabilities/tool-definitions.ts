import { createHash } from 'node:crypto';
import { countHiddenCharacters } from './hidden-characters.js';
import { isStorableText, ServerInvalid, toolNamePattern } from './mcp-format.js';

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

const toolLimits = { schemaBytes: 65_536, schemaDepth: 64, descriptionLength: 8_192 } as const;

const byKey = ([a]: [string, unknown], [b]: [string, unknown]) => Number(a > b) - Number(a < b);

// Walks the value with its own stack instead of recursing, so no depth can exhaust the call stack.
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

// A listing is untrusted: anything but an object with a text name is refused before it's hashed, and a description or read-only
// hint of the wrong type counts as absent.
export function toToolDefinition(input: ListedToolInput): ToolDefinition {
  const tool: Partial<ListedToolInput> = typeof input === 'object' && input !== null && !Array.isArray(input) ? input : {};
  const { inputSchema = {}, annotations } = tool;
  const name = typeof tool.name === 'string' ? tool.name : '';
  const description = typeof tool.description === 'string' ? tool.description : '';
  const fields: { field: string; code: string }[] = [];
  const report = (field: string, code: string) => fields.push({ field, code });
  if (!isStorableText(name)) report('name', 'TEXT_INVALID');
  else if (!toolNamePattern.test(name)) report('name', 'TOOL_NAME_INVALID');
  if (!isStorableText(description)) report('description', 'TEXT_INVALID');
  else if (description.length > toolLimits.descriptionLength) report('description', 'TOOL_TOO_LARGE');
  const tooDeep = nestedDeeperThan(inputSchema, toolLimits.schemaDepth);
  const schema = tooDeep ? '' : canonicalJson(inputSchema);
  if (tooDeep || Buffer.byteLength(schema) > toolLimits.schemaBytes) report('inputSchema', 'TOOL_TOO_LARGE');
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

// The read-only hint isn't hashed, yet a client may run a read-only tool without asking, so a change to it alone is a change too.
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
    changed: [...after.values()].filter((tool) => differs(tool, before.get(tool.name))).map(({ name }) => name).sort(),
  };
}
