import { context, type Context } from '@opentelemetry/api';
import type { CsrfDto } from '../../../shared/slices/identity/schemas.js';
import type { SkillFile, SkillPage } from '../../../shared/slices/skills/schemas.js';
import { PortalReadError, readPortal } from '../../shell/http/client.js';
import { tracedFetch } from '../../shell/telemetry/fetch.js';
import { isDirectory } from '../../shell/ui/file-drop.js';
import {
  BASE64_ENCODE_CHUNK_BYTES,
  MAX_GENERATED_SKILL_MD_CHARS,
  SKILL_BUDGET_LIMITS,
  SKILL_PICKER_CLUTTER_NAMES,
  SKILL_STATIC_FIELD_MESSAGES,
  SKILL_SUBJECT_FIELD_MESSAGES,
  SKILLS_API_PATH,
  SKILLS_GENERATE_API_PATH,
} from './constants.js';

export function listSkills(archived: boolean, cursor: string | undefined, signal: AbortSignal, traceContext?: Context): Promise<SkillPage> {
  const query = new URLSearchParams({ archived: String(archived) });
  if (cursor) query.set('cursor', cursor);
  return readStore(`${SKILLS_API_PATH}?${query}`, signal, traceContext);
}

/** Raw file bytes read from a browser `<input type="file">` selection. */
export interface SelectedFile {
  path: string;
  bytes: Uint8Array;
}

/** Browser `File` paired with its normalized skill-relative path prior to reading bytes. */
export interface PickedFile {
  path: string;
  file: File;
}

interface SentFiles {
  readonly [index: number]: { path: string } | undefined;
}

const clutter = new Set<string>(SKILL_PICKER_CLUTTER_NAMES);
const decoder = new TextDecoder('utf-8', { fatal: true });

/** Performs a traced JSON GET against a skills store endpoint. */
export function readStore<T>(url: string, signal: AbortSignal, traceContext?: Context): Promise<T> {
  return readPortal<T>(url, signal, undefined, traceContext ?? context.active());
}

/** Performs a CSRF-protected JSON mutation against a skills store endpoint, returning `undefined` on `204`. */
export async function sendStore<T>(
  url: string,
  method: 'POST' | 'PUT' | 'DELETE',
  body: object | undefined,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<T | undefined> {
  const parentCtx = traceContext ?? context.active();
  const { csrfToken } = await readPortal<CsrfDto>('/api/auth/csrf', signal, undefined, parentCtx);
  const response = await tracedFetch(
    url,
    {
      method,
      signal,
      headers: { 'X-CSRF-Token': csrfToken, ...(body && { 'Content-Type': 'application/json' }) },
      ...(body && { body: JSON.stringify(body) }),
    },
    parentCtx,
  );
  if (!response.ok) throw await PortalReadError.from(response);
  return response.status === 204 ? undefined : ((await response.json()) as T);
}

/** Requests a validated `SKILL.md` proposal from `POST /api/settings/skills/generate`. */
export async function generateSkill(
  description: string,
  signal: AbortSignal,
  traceContext?: Context,
): Promise<string> {
  const parentCtx = traceContext ?? context.active();
  const result = await sendStore<unknown>(
    SKILLS_GENERATE_API_PATH,
    'POST',
    { description },
    signal,
    parentCtx,
  );
  if (
    typeof result !== 'object' ||
    result === null ||
    Object.keys(result).length !== 1 ||
    !('skillMd' in result) ||
    typeof result.skillMd !== 'string' ||
    !result.skillMd.trim() ||
    result.skillMd.length > MAX_GENERATED_SKILL_MD_CHARS
  ) {
    throw new PortalReadError('GENERATION_RESPONSE_INVALID', 502);
  }
  return result.skillMd;
}

/** Strips shared top-level folder prefixes and OS/VCS clutter from browser file picker selections. */
export function pickSkillFiles(files: Iterable<File>): PickedFile[] {
  const chosen = [...files].map((file) => ({ file, relativePath: file.webkitRelativePath || file.name }));
  const tops = new Set(chosen.map(({ relativePath }) => relativePath.split('/', 1)[0]));
  const shared = tops.size === 1 && chosen.every(({ relativePath }) => relativePath.includes('/'));
  return chosen.flatMap(({ file, relativePath }) => {
    const path = shared ? relativePath.slice(relativePath.indexOf('/') + 1) : relativePath;
    return path.split('/').some((segment) => clutter.has(segment)) ? [] : [{ path, file }];
  });
}

function isFile(entry: FileSystemEntry): entry is FileSystemFileEntry {
  return entry.isFile;
}

/** Directory readers return batches. Keep the root out of the bundle just like the folder picker. */
export async function droppedSkillFolder(root: FileSystemDirectoryEntry): Promise<PickedFile[]> {
  const picked: PickedFile[] = [];
  async function visit(folder: FileSystemDirectoryEntry, prefix: string) {
    const reader = folder.createReader();
    while (!selectionProblem(picked)) {
      const page = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!page.length) break;
      for (const entry of page) {
        if (clutter.has(entry.name)) continue;
        const path = prefix + entry.name;
        if (isDirectory(entry)) await visit(entry, `${path}/`);
        else if (isFile(entry)) {
          const file = await new Promise<File>((resolve, reject) => entry.file(resolve, reject));
          picked.push({ path, file });
        }
        if (selectionProblem(picked)) return;
      }
    }
  }
  await visit(root, '');
  return picked;
}

/** Checks file count and aggregate byte limits before reading browser `File` blobs into memory. */
export function selectionProblem(
  picked: readonly PickedFile[],
): 'TOO_MANY_FILES' | 'TOTAL_TOO_LARGE' | undefined {
  if (picked.length > SKILL_BUDGET_LIMITS.files) return 'TOO_MANY_FILES';
  return picked.reduce((total, { file }) => total + file.size, 0) > SKILL_BUDGET_LIMITS.totalBytes
    ? 'TOTAL_TOO_LARGE'
    : undefined;
}

/** Reads all selected `PickedFile` blobs into `Uint8Array` buffers. */
export function readSelection(picked: readonly PickedFile[]): Promise<SelectedFile[]> {
  return Promise.all(
    picked.map(async ({ path, file }) => ({ path, bytes: new Uint8Array(await file.arrayBuffer()) })),
  );
}

function textOf(bytes: Uint8Array): string | undefined {
  try {
    const text = decoder.decode(bytes);
    return /[\u0000-\u0008\u000B\u000C\u000E-\u001F]/.test(text) ? undefined : text;
  } catch {
    return undefined;
  }
}

function base64Of(bytes: Uint8Array): string {
  let binary = '';
  for (let start = 0; start < bytes.length; start += BASE64_ENCODE_CHUNK_BYTES) {
    binary += String.fromCharCode(...bytes.subarray(start, start + BASE64_ENCODE_CHUNK_BYTES));
  }
  return btoa(binary);
}

/** Converts selected byte buffers into UTF-8 `text` or `base64` wire `SkillFile` entries. */
export function toSkillFiles(selection: readonly SelectedFile[]): SkillFile[] {
  return selection.map(({ path, bytes }) => {
    const text = textOf(bytes);
    return text === undefined ? { path, base64: base64Of(bytes) } : { path, text };
  });
}

function fileSubject(field: string, sent: SentFiles): string {
  const index = /^files\[(\d+)\]$/.exec(field)?.[1];
  if (index === undefined) return field;
  return sent[Number(index)]?.path ?? `File ${Number(index) + 1}`;
}

/** Formats a server field error into an actionable plain-English sentence naming the offending file when known. */
export function fieldMessage(problem: { field: string; code: string }, sent: SentFiles = []): string {
  const staticMessage = SKILL_STATIC_FIELD_MESSAGES[problem.code];
  if (staticMessage !== undefined) return staticMessage;
  const suffix = SKILL_SUBJECT_FIELD_MESSAGES[problem.code];
  if (suffix !== undefined) return `${fileSubject(problem.field, sent)} ${suffix}`;
  return problem.code;
}

/** Formats a singular/plural hidden Unicode character count badge label. */
export function hiddenCharactersLabel(count: number): string {
  return count === 1 ? '1 hidden character' : `${count} hidden characters`;
}
