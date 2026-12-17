import { marked } from 'marked';
import type {
  SkillFile,
  SkillRow,
  SkillVersionSummary,
} from '../../../shared/slices/skills/schemas.js';
import { SKILL_BUDGET_LIMITS } from './constants.js';

/** Budget limits displayed on skill bundle meters and capacity indicators. */
export const skillBudgetLimits = SKILL_BUDGET_LIMITS;

/** In-progress draft state parked per skill in the shell draft store. */
export type SkillDraft = {
  baseVersion: number;
  files: SkillFile[];
  selectedPath: string;
  note: string;
};

/** Resolves a Markdown link `href` relative to `source` inside a skill bundle, returning `null` for external/anchor links and `''` on invalid traversal. */
export function localPath(source: string, href: string): string | null {
  if (!href || /^(?:[a-z][\w+.-]*:|[?#/\\])/i.test(href)) return null;
  let relative: string;
  try {
    relative = decodeURIComponent(href.split(/[?#]/, 1)[0]!);
  } catch (error) {
    if (error instanceof URIError) return '';
    throw error;
  }
  if (relative.startsWith('/') || /[\\:\0]/.test(relative)) return '';
  const prefix = source.split('/').slice(0, -1);
  for (const part of relative.split('/')) {
    if (part === '..') {
      if (!prefix.pop()) return '';
    } else if (part && part !== '.') prefix.push(part);
  }
  return prefix.join('/');
}

/** Extracts deduplicated local bundle relative paths linked from a Markdown `SkillFile`. */
export function bundleLinks(file: SkillFile): string[] {
  if (!('text' in file) || !/\.md(?:own|x)?$/i.test(file.path)) return [];
  const paths = new Set<string>();
  marked.walkTokens(marked.lexer(file.text), (token) => {
    if (token.type !== 'link' && token.type !== 'image') return;
    const path = localPath(file.path, token.href);
    if (path !== null) paths.add(path || token.href);
  });
  return [...paths];
}

/** Annotated figure callout note displayed beside the rendered `SKILL.md` playbook. */
export interface PlaybookCallout {
  figure: string;
  title: string;
  detail: string;
}

/** Structural anatomy extracted from `SKILL.md` Markdown instructions. */
export interface MarkdownAnatomy {
  headings: string[];
  stepCount: number;
  neverCount: number;
  toolMentions: string[];
  callouts: PlaybookCallout[];
}

/** Per-file byte and share summary within a skill bundle. */
export interface BundleFileEntry {
  path: string;
  encoding: 'text' | 'base64';
  bytes: number;
  sharePct: number;
}

/** Aggregate size, file count, text/binary mix, and meter segment summary for a skill bundle. */
export interface BundleSummary {
  fileCount: number;
  totalBytes: number;
  skillMdBytes: number;
  fileSegments: number;
  sizeSegments: number;
  textCount: number;
  binaryCount: number;
  textPct: number;
  binaryPct: number;
  entries: BundleFileEntry[];
}

/** Catalog-level counts across loaded skill rows. */
export interface StoreSummary {
  total: number;
  builtIn: number;
  owner: number;
  flagged: number;
}

const encoder = new TextEncoder();

/** Formats a byte count into `B`, `KB`, or `MB`. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1_048_576) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1_048_576).toFixed(2)} MB`;
}

/** Abbreviates long SHA-256 hex digests to `8…4` characters. */
export function shortHash(hash: string): string {
  if (hash.length <= 14) return hash;
  return `${hash.slice(0, 8)}…${hash.slice(-4)}`;
}

/** Estimates the decoded byte length of a text or base64 `SkillFile`. */
export function estimateFileBytes(file: SkillFile): number {
  if ('text' in file) return encoder.encode(file.text).byteLength;
  const trimmed = file.base64.replace(/\s+/g, '');
  if (!trimmed.length) return 0;
  const padding = trimmed.endsWith('==') ? 2 : trimmed.endsWith('=') ? 1 : 0;
  return Math.max(0, Math.floor((trimmed.length * 3) / 4) - padding);
}

function segmentsFor(used: number, max: number): number {
  if (used <= 0) return 0;
  return Math.min(
    skillBudgetLimits.meterSegments,
    Math.max(1, Math.ceil((used / max) * skillBudgetLimits.meterSegments)),
  );
}

/** Computes file counts, byte totals, text/binary mix, and meter segments for `files`. */
export function summarizeBundle(
  files: readonly SkillFile[],
  summaryFiles?: readonly SkillVersionSummary['files'][number][],
): BundleSummary {
  const byPath = new Map(summaryFiles?.map((entry) => [entry.path, entry]) ?? []);
  const raw = files.map((file) => {
    const recorded = byPath.get(file.path);
    const encoding: 'text' | 'base64' = recorded?.encoding ?? ('text' in file ? 'text' : 'base64');
    const bytes = recorded?.bytes ?? estimateFileBytes(file);
    return { path: file.path, encoding, bytes };
  });
  const totalBytes = raw.reduce((sum, entry) => sum + entry.bytes, 0);
  const skillMdBytes = raw.find((entry) => entry.path === 'SKILL.md')?.bytes ?? 0;
  const textCount = raw.filter((entry) => entry.encoding === 'text').length;
  const binaryCount = raw.length - textCount;
  const textBytes = raw.filter((entry) => entry.encoding === 'text').reduce((sum, entry) => sum + entry.bytes, 0);
  const textPct = totalBytes > 0 ? Math.round((textBytes / totalBytes) * 100) : raw.length > 0 ? 100 : 0;
  const binaryPct = raw.length > 0 ? 100 - textPct : 0;
  const entries = raw.map((entry) => ({
    ...entry,
    sharePct: totalBytes > 0 ? Math.max(4, Math.round((entry.bytes / totalBytes) * 100)) : 0,
  }));
  return {
    fileCount: raw.length,
    totalBytes,
    skillMdBytes,
    fileSegments: segmentsFor(raw.length, skillBudgetLimits.files),
    sizeSegments: segmentsFor(totalBytes, skillBudgetLimits.totalBytes),
    textCount,
    binaryCount,
    textPct,
    binaryPct,
    entries,
  };
}

/** Extracts headings, ordered steps, boundary clauses, tool mentions, and figure callouts from `SKILL.md`. */
export function analyzeSkillMarkdown(body: string, companionCount: number): MarkdownAnatomy {
  const headings: string[] = [];
  const tools = new Set<string>();
  let stepCount = 0;
  let neverCount = 0;
  let section = '';

  for (const rawLine of body.split(/\r?\n/)) {
    const line = rawLine.trim();
    const heading = /^#{1,3}\s+(.+)$/.exec(line);
    if (heading) {
      const title = heading[1]!.trim();
      headings.push(title);
      section = title.toLowerCase();
      continue;
    }
    if (/^\d+\.\s+\S/.test(line)) stepCount += 1;
    const isBullet = /^[-*]\s+\S/.test(line);
    if (isBullet && (section.includes('never') || /^[-*]\s+never\b/i.test(line))) {
      neverCount += 1;
    }
    if (isBullet && section.includes('tool')) {
      for (const match of line.matchAll(/`([a-z0-9_.-]+)`/gi)) {
        tools.add(match[1]!);
      }
    }
  }

  const toolMentions = [...tools];
  const callouts: PlaybookCallout[] = [];

  if (stepCount > 0) {
    callouts.push({
      figure: 'Fig A',
      title: stepCount === 1 ? '1 ordered step' : `${stepCount} ordered steps`,
      detail: 'Parsed directly from numbered instructions in SKILL.md.',
    });
  } else if (headings.length > 0) {
    callouts.push({
      figure: 'Fig A',
      title: headings.length === 1 ? '1 section' : `${headings.length} sections`,
      detail: headings.slice(0, 3).join(' · '),
    });
  } else {
    callouts.push({
      figure: 'Fig A',
      title: 'Concise instruction sheet',
      detail: 'Loaded verbatim at /loadout/skills when pinned to a BYOC role loadout.',
    });
  }

  if (neverCount > 0) {
    callouts.push({
      figure: 'Fig B',
      title: neverCount === 1 ? '1 explicit boundary' : `${neverCount} explicit boundaries`,
      detail: 'Hard "Never" clauses protecting scope and trust boundaries.',
    });
  } else if (toolMentions.length > 0) {
    callouts.push({
      figure: 'Fig B',
      title: toolMentions.length === 1 ? '1 tool referenced' : `${toolMentions.length} tools referenced`,
      detail: toolMentions.slice(0, 3).join(', '),
    });
  }

  callouts.push(
    companionCount > 0
      ? {
          figure: 'Fig C',
          title: companionCount === 1 ? '1 side-file mounted' : `${companionCount} side-files mounted`,
          detail: 'Mounted read-only beside SKILL.md inside the BYOC runner container.',
        }
      : {
          figure: 'Fig C',
          title: 'Single-file playbook',
          detail: 'Self-contained SKILL.md mounted read-only on BYOC runs; never committed to git.',
        },
  );

  return { headings, stepCount, neverCount, toolMentions, callouts };
}

/** Summarizes built-in, owner, and hidden-character flagged counts across `skills`. */
export function summarizeStore(skills: readonly SkillRow[]): StoreSummary {
  let builtIn = 0;
  let owner = 0;
  let flagged = 0;
  for (const skill of skills) {
    if (skill.origin === 'builtin') builtIn += 1;
    else owner += 1;
    if (skill.hiddenCharacters > 0) flagged += 1;
  }
  return { total: skills.length, builtIn, owner, flagged };
}
