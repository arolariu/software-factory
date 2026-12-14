export interface RepositoryDocumentationEntry {
  path: string;
  kind: 'docs' | 'adr';
  title: string | null;
  excerpt: string;
  fingerprint: string;
  depth: number;
}

export interface RepositoryDocumentationSelectionOptions {
  maxFiles?: number;
  maxCharacters?: number;
  maxExcerptCharacters?: number;
}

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
  maxFiles: 5,
  maxCharacters: 10_000,
  maxExcerptCharacters: 2_500,
};

const stopWords = new Set([
  'a', 'an', 'and', 'are', 'as', 'at', 'be', 'by', 'for', 'from', 'in', 'is', 'it', 'of', 'on', 'or',
  'the', 'to', 'with',
]);

function positive(value: number | undefined, fallback: number): number {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : fallback;
}

function tokens(value: string): Set<string> {
  return new Set(value.normalize('NFKC').toLocaleLowerCase('en-US').match(/[\p{L}\p{N}]+/gu) ?? []);
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function excerptScore(queryTokens: ReadonlySet<string>, entry: RepositoryDocumentationEntry): number {
  const pathTokens = tokens(entry.path);
  const titleTokens = tokens(entry.title ?? '');
  const bodyTokens = tokens(entry.excerpt);
  let score = 0;

  for (const token of queryTokens) {
    if (pathTokens.has(token)) score += 8;
    if (titleTokens.has(token)) score += 6;
    if (bodyTokens.has(token)) score += 1;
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
  const queryTokens = new Set([...tokens(query)].filter((token) => !stopWords.has(token)));
  if (queryTokens.size === 0 || entries.length === 0 || limits.maxCharacters < 2) return [];

  const ranked: RankedEntry[] = entries
    .map((entry) => ({
      entry,
      score: excerptScore(queryTokens, entry),
      normalizedPath: entry.path.normalize('NFKC').replaceAll('\\', '/').toLocaleLowerCase('en-US'),
    }))
    .filter(({ score }) => score > 0)
    .sort((a, b) =>
      b.score - a.score ||
      Number(b.entry.kind === 'adr') - Number(a.entry.kind === 'adr') ||
      a.entry.depth - b.entry.depth ||
      compareText(a.normalizedPath, b.normalizedPath) ||
      compareText(a.entry.path, b.entry.path) ||
      compareText(a.entry.fingerprint, b.entry.fingerprint),
    );

  const perFileLimit = Math.min(limits.maxExcerptCharacters, Math.floor(limits.maxCharacters / 2));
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
