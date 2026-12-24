import {
  DOC_BODY_TOKEN_SCORE,
  DOC_PATH_TOKEN_SCORE,
  DOC_SELECTION_DEFAULT_MAX_CHARACTERS,
  DOC_SELECTION_DEFAULT_MAX_EXCERPT_CHARACTERS,
  DOC_SELECTION_DEFAULT_MAX_FILES,
  DOC_STOP_WORDS,
  DOC_TITLE_TOKEN_SCORE,
} from '../constants.js';
import type {
  RepositoryDocumentationEntry,
  RepositoryDocumentationSelectionOptions,
} from '../types.js';

export type { RepositoryDocumentationEntry, RepositoryDocumentationSelectionOptions };

interface Limits {
  maxFiles: number;
  maxCharacters: number;
  maxExcerptCharacters: number;
}

interface RankedEntry {
  entry: RepositoryDocumentationEntry;
  score: number;
  normalizedPath: string;
}

const defaults: Limits = {
  maxFiles: DOC_SELECTION_DEFAULT_MAX_FILES,
  maxCharacters: DOC_SELECTION_DEFAULT_MAX_CHARACTERS,
  maxExcerptCharacters: DOC_SELECTION_DEFAULT_MAX_EXCERPT_CHARACTERS,
};

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function tokens(value: string): Set<string> {
  return new Set(
    value.normalize('NFKC').toLocaleLowerCase('en-US').match(/[\p{L}\p{N}]+/gu) ?? [],
  );
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function excerptScore(
  queryTokens: ReadonlySet<string>,
  entry: RepositoryDocumentationEntry,
): number {
  const pathTokens = tokens(entry.path);
  const titleTokens = tokens(entry.title ?? '');
  const bodyTokens = tokens(entry.excerpt);
  let score = 0;

  for (const token of queryTokens) {
    if (pathTokens.has(token)) score += DOC_PATH_TOKEN_SCORE;
    if (titleTokens.has(token)) score += DOC_TITLE_TOKEN_SCORE;
    if (bodyTokens.has(token)) score += DOC_BODY_TOKEN_SCORE;
  }

  return score;
}

function truncateExcerpt(value: string, limit: number): string {
  if (value.length <= limit) return value;
  if (limit < 2) return '';

  const prefixLimit = limit - 1;
  let end = prefixLimit;
  const newline = value.lastIndexOf('\n', prefixLimit - 1);
  if (newline > 0) {
    end = newline;
  } else {
    while (end > 0 && !/\s/u.test(value[end - 1]!)) end--;
  }
  if (end > 0 && /[\uD800-\uDBFF]/.test(value[end - 1]!)) end--;

  const prefix = value.slice(0, end).trimEnd();
  return prefix ? `${prefix}…` : '';
}

/**
 * Ranks and truncates repository documentation excerpts matching `query` within bounded
 * file and character budgets, preferring ADR entries and shallower paths on score ties.
 */
export function selectRepositoryDocumentation(
  entries: readonly RepositoryDocumentationEntry[],
  query: string,
  options: RepositoryDocumentationSelectionOptions = {},
): RepositoryDocumentationEntry[] {
  const limits: Limits = {
    maxFiles: positive(options.maxFiles, defaults.maxFiles),
    maxCharacters: positive(options.maxCharacters, defaults.maxCharacters),
    maxExcerptCharacters: positive(options.maxExcerptCharacters, defaults.maxExcerptCharacters),
  };
  const queryTokens = new Set([...tokens(query)].filter((token) => !DOC_STOP_WORDS.has(token)));
  if (queryTokens.size === 0 || entries.length === 0 || limits.maxCharacters < 2) return [];

  const ranked: RankedEntry[] = entries
    .map((entry) => ({
      entry,
      score: excerptScore(queryTokens, entry),
      normalizedPath: entry.path.normalize('NFKC').replaceAll('\\', '/').toLocaleLowerCase('en-US'),
    }))
    .filter(({ score }) => score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.entry.kind === 'adr') - Number(a.entry.kind === 'adr') ||
        a.entry.depth - b.entry.depth ||
        compareText(a.normalizedPath, b.normalizedPath) ||
        compareText(a.entry.path, b.entry.path) ||
        compareText(a.entry.fingerprint, b.entry.fingerprint),
    );

  const perFileLimit = Math.min(
    limits.maxExcerptCharacters,
    Math.floor(limits.maxCharacters / 2),
  );
  const selected: RepositoryDocumentationEntry[] = [];
  let usedCharacters = 0;

  for (const { entry } of ranked) {
    if (selected.length >= limits.maxFiles) break;
    const remaining = limits.maxCharacters - usedCharacters;
    if (remaining < 2) break;
    const excerpt = truncateExcerpt(entry.excerpt, Math.min(perFileLimit, remaining));
    if (!excerpt) continue;

    selected.push({ ...entry, excerpt });
    usedCharacters += excerpt.length;
  }

  return selected;
}
