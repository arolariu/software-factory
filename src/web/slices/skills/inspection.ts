import { parseDocument } from 'yaml';
import { countHidden, textInvalid } from '../../../shared/slices/agents/format.js';
import type { SkillFile } from '../../../shared/slices/skills/schemas.js';
import { SKILL_NAME_PATTERN } from '../../../shared/slices/skills/skill-name.js';
import {
  bundleLinks,
  formatBytes,
  skillBudgetLimits as limits,
  summarizeBundle,
} from './infographic.js';

/** Outcome of a single client-side bundle inspection check. */
export interface InspectionResult {
  check: string;
  state: 'clear' | 'review' | 'error' | 'advisory';
  summary: string;
  paths: readonly string[];
}

function frontmatter(text: string): InspectionResult {
  const block = /^\uFEFF?---\r?\n([\s\S]*?)^(?:---|\.\.\.)\r?$/m.exec(text);
  const doc = block?.index === 0 ? parseDocument(block[1]!, { prettyErrors: false, uniqueKeys: true }) : null;
  const field = (key: string) => {
    const value = doc?.get(key);
    return typeof value === 'string' ? value : '';
  };
  const name = field('name');
  const description = field('description');
  const compatibility = field('compatibility');
  const valid =
    doc &&
    !doc.errors.length &&
    new RegExp(SKILL_NAME_PATTERN).test(name) &&
    name.length <= limits.name &&
    description.length &&
    description.length <= limits.description &&
    compatibility.length <= limits.compatibility &&
    (!doc.has('compatibility') || typeof doc.get('compatibility') === 'string');
  return {
    check: 'Frontmatter',
    state: valid ? 'clear' : 'error',
    paths: valid ? [] : ['SKILL.md'],
    summary: `${valid ? '' : 'Check YAML and required fields. '}Name ${name.length}/${limits.name}, description ${description.length}/${limits.description}, compatibility ${compatibility.length}/${limits.compatibility}`,
  };
}

function complexity(graph: Map<string, string[]>): InspectionResult {
  const visiting = new Set<string>();
  const depths = new Map<string, number>();
  const cycles = new Set<string>();
  function depth(path: string): number {
    if (visiting.has(path)) {
      cycles.add(path);
      return 0;
    }
    const known = depths.get(path);
    if (known !== undefined) return known;
    visiting.add(path);
    let longest = 0;
    for (const child of graph.get(path) ?? []) {
      if (graph.has(child)) longest = Math.max(longest, 1 + depth(child));
    }
    visiting.delete(path);
    depths.set(path, longest);
    return longest;
  }
  const longest = Math.max(0, ...[...graph.keys()].map(depth));
  const fanOut = Math.max(0, ...[...graph.values()].map((paths) => paths.length));
  return {
    check: 'Complexity',
    state: 'advisory',
    paths: [...cycles],
    summary: `Reference depth ${longest}, maximum fan-out ${fanOut}. ${cycles.size ? 'Cycle detected.' : 'No cycles.'}`,
  };
}

/**
 * Incrementally inspects `files` on the client (yielding to the browser between batches) and emits
 * {@link InspectionResult} entries until complete or `signal` aborts.
 */
export async function inspectBundle(
  files: readonly SkillFile[],
  signal: AbortSignal,
  onResult: (result: InspectionResult) => void,
): Promise<void> {
  if (signal.aborted) return;
  const yieldToBrowser = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
  const report = (result: InspectionResult) => {
    if (!signal.aborted) onResult(result);
  };
  const main = files.find((file) => file.path === 'SKILL.md');
  const summary = summarizeBundle(files);
  const tooLarge =
    files.length > limits.files ||
    summary.totalBytes > limits.totalBytes ||
    summary.skillMdBytes > limits.skillMdBytes;
  report({
    check: 'Size',
    state: tooLarge ? 'error' : 'clear',
    paths: [],
    summary: `${files.length}/${limits.files} files, ${formatBytes(summary.totalBytes)}/5 MiB, SKILL.md ${formatBytes(summary.skillMdBytes)}/256 KiB`,
  });
  if (tooLarge || signal.aborted) return;
  await yieldToBrowser();
  if (signal.aborted) return;
  report(frontmatter(main && 'text' in main ? main.text : ''));
  const paths = new Set<string>();
  const invalid: string[] = [];
  const encoding: string[] = [];
  const hidden: string[] = [];
  const graph = new Map<string, string[]>();
  for (const [index, file] of files.entries()) {
    if (index % 8 === 0) await yieldToBrowser();
    if (signal.aborted) return;
    const path = file.path;
    const parts = path.split('/');
    if (
      path.length > limits.path ||
      !path.isWellFormed() ||
      parts.length > limits.parts ||
      /[\\:\x00-\x1f\x7f]/.test(path) ||
      parts.some((part) => !part || part === '.' || part === '..') ||
      paths.has(path.toLowerCase())
    ) {
      invalid.push(path);
    }
    paths.add(path.toLowerCase());
    if ('text' in file) {
      if (textInvalid(file.text)) encoding.push(path);
      const text = path === 'SKILL.md' ? file.text.replace(/^\uFEFF/, '') : file.text;
      if (countHidden(text) || countHidden(path)) hidden.push(path);
    } else {
      try {
        if (file === main || btoa(atob(file.base64)) !== file.base64) encoding.push(path);
      } catch (error) {
        if (!(error instanceof DOMException)) throw error;
        encoding.push(path);
      }
    }
    graph.set(path, bundleLinks(file));
  }
  report({
    check: 'Paths',
    state: invalid.length ? 'error' : 'clear',
    paths: invalid,
    summary: `${invalid.length} invalid or duplicate paths. Limit: ${limits.path} characters, ${limits.parts} parts.`,
  });
  report({
    check: 'Encoding',
    state: encoding.length ? 'error' : 'clear',
    paths: encoding,
    summary: `${encoding.length} invalid text or base64 files.`,
  });
  report({
    check: 'Unicode',
    state: hidden.length ? 'review' : 'clear',
    paths: hidden,
    summary: `${hidden.length} files with hidden characters.`,
  });
  await yieldToBrowser();
  if (signal.aborted) return;
  const missing = [...new Set([...graph.values()].flat().filter((path) => !graph.has(path)))];
  report({
    check: 'References',
    state: missing.length ? 'review' : 'clear',
    paths: missing,
    summary: `${missing.length} unresolved local links.`,
  });
  report(complexity(graph));
}
