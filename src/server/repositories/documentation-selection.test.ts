import { expect, it } from 'vitest';
import type { RepositoryDocumentationEntry } from './documentation-cache.js';
import { selectRepositoryDocumentation } from './documentation-selection.js';

function entry(
  path: string,
  options: Partial<RepositoryDocumentationEntry> = {},
): RepositoryDocumentationEntry {
  return {
    path,
    kind: 'docs',
    title: null,
    excerpt: 'General repository guidance.',
    fingerprint: path,
    depth: path.split('/').length - 1,
    ...options,
  };
}

it('ranks path and heading matches above body-only matches and stays deterministic', () => {
  const entries = [
    entry('docs/general.md', { excerpt: 'Use the repository release checklist.' }),
    entry('docs/deploy/release.md', { title: 'Release checklist' }),
    entry('docs/release-notes.md', { title: 'Release notes' }),
  ];

  const first = selectRepositoryDocumentation(entries, 'release checklist');
  const second = selectRepositoryDocumentation([...entries].reverse(), 'release checklist');

  expect(first.map(({ path }) => path)).toEqual([
    'docs/deploy/release.md',
    'docs/release-notes.md',
    'docs/general.md',
  ]);
  expect(second).toEqual(first);
});

it('ignores common query words when ranking repository guidance', () => {
  const entries = [
    ...Array.from({ length: 5 }, (_, i) => entry(`docs/guide-${i}.md`, { title: 'A guide' })),
    entry('docs/events.md', { excerpt: 'Configure the webhook.' }),
  ];

  expect(selectRepositoryDocumentation(entries, 'Add a webhook').map(({ path }) => path))
    .toEqual(['docs/events.md']);
  expect(selectRepositoryDocumentation(entries, 'a the')).toEqual([]);
});

it('uses ADR and shallow-document preferences to break equal relevance ties', () => {
  const entries = [
    entry('docs/nested/guide.md', { title: 'Deploy guide', depth: 3 }),
    entry('docs/adr/0001-deploy.md', { kind: 'adr', title: 'Deploy guide', depth: 2 }),
    entry('adrs/0002-deploy.md', { kind: 'adr', title: 'Deploy guide', depth: 1 }),
    entry('docs/deploy.md', { title: 'Deploy guide', depth: 1 }),
  ];

  expect(selectRepositoryDocumentation(entries, 'deploy guide').map(({ path }) => path)).toEqual([
    'adrs/0002-deploy.md',
    'docs/adr/0001-deploy.md',
    'docs/deploy.md',
    'docs/nested/guide.md',
  ]);
});

it('enforces file and aggregate character budgets and truncates on line boundaries', () => {
  const entries = [
    entry('docs/a.md', {
      title: 'Deploy guide',
      excerpt: 'Deploy guide\n\n' + 'Long details '.repeat(20),
    }),
    entry('docs/b.md', { title: 'Deploy guide', excerpt: 'Deploy guide\n\nSecond source.' }),
    entry('docs/c.md', { title: 'Deploy guide', excerpt: 'Deploy guide\n\nThird source.' }),
  ];

  const selected = selectRepositoryDocumentation(entries, 'deploy guide', {
    maxFiles: 3,
    maxCharacters: 40,
    maxExcerptCharacters: 30,
  });

  expect(selected).toHaveLength(3);
  expect(selected.map(({ excerpt }) => excerpt)).toEqual([
    'Deploy guide…',
    'Deploy guide…',
    'Deploy guide…',
  ]);
  expect(selected.reduce((total, item) => total + item.excerpt.length, 0)).toBeLessThanOrEqual(40);
  expect(selected.every(({ path }) => path.startsWith('docs/'))).toBe(true);
});

it('caps an individual excerpt so a single long or weak match cannot take the whole budget', () => {
  const selected = selectRepositoryDocumentation([
    entry('docs/large.md', { excerpt: `deploy ${'x'.repeat(1_000)}` }),
    entry('docs/weak.md', { excerpt: 'A guide with unrelated text.' }),
    entry('docs/second.md', { excerpt: 'deploy reference' }),
  ], 'deploy', { maxCharacters: 100, maxExcerptCharacters: 1_000 });

  expect(selected.map(({ path }) => path)).toEqual(['docs/large.md', 'docs/second.md']);
  expect(selected[0]!.excerpt.length).toBeLessThanOrEqual(50);
  expect(selected.reduce((total, item) => total + item.excerpt.length, 0)).toBeLessThanOrEqual(100);
});

it('truncates an overlong line at a word boundary and skips an unbroken overlong word', () => {
  const selected = selectRepositoryDocumentation([
    entry('docs/overlong-line.md', {
      title: 'Deploy',
      excerpt: 'deploy this line is very long beyond the excerpt limit',
    }),
    entry('docs/unbroken.md', {
      title: 'Deploy',
      excerpt: `deploy${'x'.repeat(40)}`,
    }),
    entry('docs/next.md', { title: 'Deploy', excerpt: 'deploy next' }),
  ], 'deploy', { maxFiles: 3, maxCharacters: 80, maxExcerptCharacters: 20 });

  expect(selected.map(({ path, excerpt }) => ({ path, excerpt }))).toEqual([
    { path: 'docs/next.md', excerpt: 'deploy next' },
    { path: 'docs/overlong-line.md', excerpt: 'deploy this line…' },
  ]);
});

it('returns no excerpts for empty indexes, irrelevant queries, and unusable tiny budgets', () => {
  const entries = [entry('docs/guide.md')];

  expect(selectRepositoryDocumentation([], 'guide')).toEqual([]);
  expect(selectRepositoryDocumentation(entries, '')).toEqual([]);
  expect(selectRepositoryDocumentation(entries, 'unrelated')).toEqual([]);
  expect(selectRepositoryDocumentation(entries, 'guide', { maxCharacters: 1 })).toEqual([]);
  expect(selectRepositoryDocumentation(entries, 'guide', { maxCharacters: 10, maxExcerptCharacters: 1 })).toEqual([]);
});

it('breaks ties by exact path and fingerprint and respects file, budget, and surrogate boundaries', () => {
  const tied = [
    entry('docs/guide.md', { title: 'Deploy', fingerprint: 'b', excerpt: 'deploy' }),
    entry('docs/guide.md', { title: 'Deploy', fingerprint: 'a', excerpt: 'deploy' }),
    entry('docs/Guide.md', { title: 'Deploy', fingerprint: 'c', excerpt: 'deploy' }),
  ];

  expect(selectRepositoryDocumentation(tied, 'deploy').map(({ path, fingerprint }) => [path, fingerprint])).toEqual([
    ['docs/Guide.md', 'c'],
    ['docs/guide.md', 'a'],
    ['docs/guide.md', 'b'],
  ]);

  expect(selectRepositoryDocumentation(tied, 'deploy', { maxFiles: 2 })).toHaveLength(2);

  const exactBudget = [
    entry('docs/a.md', { title: 'Deploy', excerpt: 'deploy 123' }),
    entry('docs/b.md', { title: 'Deploy', excerpt: 'deploy 456' }),
    entry('docs/c.md', { title: 'Deploy', excerpt: 'deploy 789' }),
  ];
  expect(selectRepositoryDocumentation(exactBudget, 'deploy', {
    maxFiles: 3,
    maxCharacters: 20,
    maxExcerptCharacters: 10,
  }).map(({ path }) => path)).toEqual(['docs/a.md', 'docs/b.md']);

  const surrogate = [entry('docs/emoji.md', { title: 'Deploy', excerpt: 'deploy \uD83D\nsecond line' })];
  expect(selectRepositoryDocumentation(surrogate, 'deploy', {
    maxCharacters: 30,
    maxExcerptCharacters: 12,
  })[0]?.excerpt).toBe('deploy…');
});
