import type { SkillFile } from '../../shared/api/capability-schemas.js';
import type { ApiDto } from '../../shared/api/schemas.js';
import { PortalReadError, readPortal } from '../portal-read.js';

export interface SelectedFile {
  relativePath: string;
  bytes: Uint8Array;
}

interface FieldProblem {
  field: string;
  code: string;
}

export function readStore<T>(url: string, signal: AbortSignal): Promise<T> {
  return readPortal<T>(url, signal);
}

// Every write carries the session's CSRF token. A 204 has no body, so it gives undefined.
export async function sendStore<T>(
  url: string, method: 'POST' | 'PUT' | 'DELETE', body: object | undefined, signal: AbortSignal,
): Promise<T | undefined> {
  const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', signal);
  const response = await fetch(url, {
    method, signal,
    headers: { 'X-CSRF-Token': csrfToken, ...(body && { 'Content-Type': 'application/json' }) },
    ...(body && { body: JSON.stringify(body) }),
  });
  if (!response.ok) throw await PortalReadError.from(response);
  return response.status === 204 ? undefined : await response.json() as T;
}

// A folder picked in the browser gives each file's path below the folder's parent; a single file gives only its name.
export function readSelection(files: FileList): Promise<SelectedFile[]> {
  return Promise.all([...files].map(async (file) => ({
    relativePath: file.webkitRelativePath || file.name,
    bytes: new Uint8Array(await file.arrayBuffer()),
  })));
}

// What operating systems and version control leave in a folder. None of it belongs to a skill.
const clutter = new Set(['.git', '.DS_Store', 'Thumbs.db', 'desktop.ini', '__MACOSX']);
const decoder = new TextDecoder('utf-8', { fatal: true });

function textOf(bytes: Uint8Array): string | undefined {
  try {
    const text = decoder.decode(bytes);
    return text.includes('\u0000') ? undefined : text;
  } catch {
    return undefined;
  }
}

// Encodes in chunks: spreading a whole file into one call would overflow the stack.
function base64Of(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += 0x8000) binary += String.fromCharCode(...bytes.subarray(start, start + 0x8000));
  return btoa(binary);
}

// The picked folder itself isn't part of the skill, so a top folder that every path shares is dropped. Files that decode as UTF-8
// without NUL go as text, which the server checks for hidden characters; anything else goes as base64.
export function toSkillFiles(selection: readonly SelectedFile[]): SkillFile[] {
  const tops = new Set(selection.map(({ relativePath }) => relativePath.split('/', 1)[0]));
  const shared = tops.size === 1 && selection.every(({ relativePath }) => relativePath.includes('/'));
  return selection.flatMap(({ relativePath, bytes }) => {
    const path = shared ? relativePath.slice(relativePath.indexOf('/') + 1) : relativePath;
    if (path.split('/').some((segment) => clutter.has(segment))) return [];
    const text = textOf(bytes);
    return [text === undefined ? { path, base64: base64Of(bytes) } : { path, text }];
  });
}

// Names a file problem's file by its path when the files that were sent are known, and by its position otherwise.
function subject(field: string, files: readonly { path: string }[]): string {
  const index = /^files\[(\d+)\]$/.exec(field)?.[1];
  if (index === undefined) return field;
  return files[Number(index)]?.path ?? `File ${Number(index) + 1}`;
}

const fieldMessages: Record<string, (subject: string) => string> = {
  MISSING_SKILL_MD: () => 'Add a SKILL.md file at the top of the skill.',
  FRONTMATTER_MISSING: () => 'SKILL.md must start with frontmatter: a --- line, the name and description, then another --- line.',
  FRONTMATTER_UNSUPPORTED: () => 'SKILL.md has frontmatter the factory can\'t read. Quote values that contain ": " or start with a ' +
    'special character, such as [, {, &, * or !. Lists, anchors and tags aren\'t supported for name, description, license, ' +
    'compatibility, metadata or allowed-tools.',
  NAME_INVALID: () => 'The name must be 1 to 64 lowercase letters, digits and hyphens, with no hyphen at the start or end and none ' +
    'doubled.',
  NAME_MISMATCH: () => 'The name in SKILL.md must stay the skill\'s name. To use another name, create a new skill.',
  DESCRIPTION_INVALID: () => 'The description must be 1 to 1,024 characters.',
  COMPATIBILITY_TOO_LONG: () => 'The compatibility note can be at most 500 characters.',
  METADATA_INVALID: () => 'The metadata must map each key, once, to a text value.',
  ALLOWED_TOOLS_INVALID: () => 'The allowed-tools value must be text, such as tool names separated by spaces.',
  PATH_INVALID: (file) => `${file} has a path the factory can't store. Use a relative path of at most 512 characters and 16 parts, ` +
    'with forward slashes and no empty, "." or ".." parts, colons, backslashes or control characters.',
  PATH_DUPLICATE: (file) => `${file} has the same path as another file, ignoring case.`,
  ENCODING_INVALID: (file) => `${file} must be UTF-8 text.`,
  TEXT_INVALID: (subject) => `${subject} isn't valid text: it holds control characters or broken Unicode.`,
  BASE64_INVALID: (file) => `${file} isn't valid base64.`,
  FILE_TOO_LARGE: (file) => `${file} is larger than 256 KiB, the most SKILL.md can hold.`,
  TOO_MANY_FILES: () => 'A skill can have at most 100 files.',
  TOTAL_TOO_LARGE: () => 'A skill version can hold at most 5 MiB of files.',
};

// One plain sentence per field code. A code without a sentence is shown as it is.
export function fieldMessage(problem: FieldProblem, files: readonly { path: string }[] = []): string {
  return fieldMessages[problem.code]?.(subject(problem.field, files)) ?? problem.code;
}

export function hiddenCharactersLabel(count: number): string {
  return count === 1 ? '1 hidden character' : `${count} hidden characters`;
}
