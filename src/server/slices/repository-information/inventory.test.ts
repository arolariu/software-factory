import { expect, it, vi } from 'vitest';
import { discoveryCache } from './discovery.js';
import { languagePacks } from './catalog.js';
import { collectInventory, readEligible, selectInventory } from './inventory.js';
import { githubSource } from './github-source.js';

const pin = { repositoryId: '42', ref: 'refs/heads/trunk', commit: 'a'.repeat(40) };
const signal = new AbortController().signal;
const file = (path: string, text = '') => ({ path, blob: 'f'.repeat(40), size: Buffer.byteLength(text) });
const files = [
  file('README.md'), file('src/Order.cs'), file('src/Other.cs'), file('.gitignore','*.tmp.ts'),
  file('src/.gitignore','Other.cs'), file('src/a.tmp.ts'), file('vendor/test.cs'),
  file('docs/skip.md', 'a'.repeat(2 ** 20)), file('a.generated.ts'), file('unsupported.txt'),
];
const reader = {
  pin: async () => pin,
  list: async () => files,
  read: async (_pin: typeof pin, entry: { path: string }) =>
    Buffer.from(entry.path === '.gitignore' ? '*.tmp.ts' : 'Other.cs'),
};

it('selects unique reviewable packs by group, not by suffix or ignored inputs', async () => {
  const pack = { ...languagePacks.find(item => item.adapter === 'tree-sitter')!, id: 'manual', suffixes: ['.manual'] };
  const list = async () => ['b/a.manual', 'a/b.manual', 'a.min.manual', 'vendor/a.manual', 'README.md'].map(path => file(path));
  const inventory = await collectInventory({ ...reader, list }, pin, signal, [pack]);
  expect(inventory.groups.map(g => [g.directory, g.format])).toEqual([['a', 'manual'], ['b', 'manual']]);
  expect(selectInventory(inventory, [0, 1]).packs).toEqual([pack]);
  expect(selectInventory(inventory, [1]).allowed('a/b.manual')).toBe(false);
});

it('evicts old reviews beyond eight or a combined 100,000 eligible files', async () => {
  const cache = discoveryCache(() => ({ digest: 'empty', groups: [] }));
  const ctx = { owner: { id: 'one' }, id: 'connection', key: 'repository', generation: 1, pin, head: null,
    reader: { ...reader, list: async () => [file('guide.md')] } };
  const pages = [];
  for (let i = 0; i < 9; i++) {
    const { fingerprint } = await cache.discover(ctx, signal);
    pages.push({ fingerprint, offset: 0 });
  }
  await expect(cache.discover(ctx, signal, pages[0])).rejects.toThrow('ACTION_UNAVAILABLE');
  await expect(cache.discover(ctx, signal, pages[1])).resolves.toMatchObject({ fingerprint: pages[1]!.fingerprint });
  ctx.reader.list = async () => Array.from({ length: 99_999 }, (_, i) => file(`${i}.md`));
  await cache.discover(ctx, signal);
  await expect(cache.discover(ctx, signal, pages[7])).rejects.toThrow('ACTION_UNAVAILABLE');
  await expect(cache.discover(ctx, signal, pages[8])).resolves.toMatchObject({ fingerprint: pages[8]!.fingerprint });
}, 30_000);

it('does not inherit approval by ancestry, format or blob', async () => {
  let sourcePreloads = 0;
  const inventory = await collectInventory({ ...reader, list: async () => [
    file('資料/章/index.md', 'abc'), file('資料/b.md', 'abc'), file('資料/a.MD', 'abc'), file('資料/b.ts'),
    file('A/index.tsx'), file('Å/Test.cs'), file('entry.md'),
  ], preload: async batch => { sourcePreloads += batch.length; } }, pin, signal);
  expect(inventory.groups).toMatchObject([
    { position: 0, directory: '.', format: 'markdown' },
    { position: 1, directory: 'A', format: 'tsx' },
    { position: 2, directory: 'Å', format: 'csharp' },
    { position: 3, directory: '資料', format: 'markdown', files: 2, bytes: 6 },
    { position: 4, directory: '資料', format: 'typescript' },
    { position: 5, directory: '資料/章', format: 'markdown', files: 1, bytes: 3 },
  ]);
  const newGroup = inventory.groups[5]!;
  expect(newGroup.approved).toBe(false);
  expect(sourcePreloads).toBe(0);
});

it('discloses only supported folder and format counts after hard and nested exclusions', async () => {
  const preload = vi.fn();
  const list = ['a/.gitignore', 'a/Other.cs', 'a/visible.md', 'bin/x.md', 'vendor/x.md', 'x.generated.ts',
    '.hidden/a.md', 'credentials/inner/x.md', 'a/secrets.md', 'Private-Key/a.md', 'x.min.js', 'x.md/../x.md',
    'a/\u202ereversed.md', 'a/\ud800.md', 'C:/x/a.md', '/absolute/a.md', 'a\\path/b.md'];
  const inventory = await collectInventory({ ...reader, preload, list: async () => list.map(path =>
    file(path, path.endsWith('.gitignore') ? 'Other.cs' : 'x')) }, pin, signal);
  expect(preload).toHaveBeenCalledExactlyOnceWith([file('a/.gitignore', 'Other.cs')], signal);
  expect(inventory.groups).toEqual([{ position: 0, directory: 'a', format: 'markdown', files: 1, bytes: 1, approved: false }]);
  const invalid = { ...reader, read: async () => Buffer.from([255]) };
  expect(await readEligible(invalid, pin, file('a/b.md', 'x'), signal)).toBeNull();
  await expect(collectInventory({ ...invalid, list: async () => [file('.gitignore', 'x')] }, pin, signal))
    .rejects.toThrow('Invalid ignore rules');
});

it('stops before reading ignore files if the listing is cancelled', async () => {
  const abort = new AbortController();
  const preload = vi.fn();
  const list = async () => { abort.abort(); return files; };
  await expect(collectInventory({ ...reader, list, preload }, pin, abort.signal)).rejects.toThrow();
  expect(preload).not.toHaveBeenCalled();
});

it('pins ignore content and file metadata even when a reader recycles its listing', async () => {
  const listing = [file('.gitignore', 'x'), file('notes/guide.md', 'x')];
  const load = (rule: string) => collectInventory({ ...reader, list: async () => listing,
    read: async () => Buffer.from(rule) }, pin, signal);
  const first = await load('x');
  expect((await load('y')).digest).not.toBe(first.digest);
  listing[1]!.path = 'other/guide.md';
  expect(first.files[0]!.path).toBe('notes/guide.md');
});

it('rejects incomplete or ambiguous inventories and never reads a denied selection', async () => {
  const ignored = file('.gitignore', '\0');
  const byte = file('README.md', 'x');
  const load = (list: typeof files) => collectInventory({ ...reader, list: async () => list,
    read: async () => Buffer.from([0]) }, pin, signal);
  await expect(load([byte, byte])).rejects.toThrow('Unsupported repository tree');
  await expect(load([ignored])).rejects.toThrow('Invalid ignore rules');
  await expect(load(Array.from({ length: 257 }, (_, i) => file(`${i}/.gitignore`)))).rejects.toMatchObject({
    limit: { resource: 'Ignore files', unit: 'items', actual: 257, maximum: 256 },
  });
  await expect(readEligible(reader, pin, byte, signal)).rejects.toThrow('Incomplete source blob');
  expect(await readEligible(reader, pin, file('private.txt'), signal)).toBeNull();
  expect(await readEligible(reader, pin, { ...byte, size: 1024 ** 2 }, signal)).toBeNull();
  for (const ref of ['HEAD', 'refs/heads/software-factory-artifacts-fixture']) {
    await expect(collectInventory(reader, { ...pin, ref }, signal)).rejects.toThrow('Invalid source ref');
  }
});

it('rejects repository or object substitution and missing GitHub blob sizes', async () => {
  const other = 'f'.repeat(40);
  const source = githubSource('42', async path => {
    if (!path) return { id: 43, default_branch: 'stable' };
    if (path.startsWith('/git/commits/')) return { sha: other, tree: { sha: other } };
    if (path.startsWith('/git/blobs/')) return { sha: other, encoding: 'base64', content: '' };
    return { truncated: false, tree: [{ type: 'blob', mode: '100755', path: 'README.md', sha: other }] };
  });
  await expect(source.pin(signal)).rejects.toThrow('Repository binding changed');
  await expect(source.list(pin, signal)).rejects.toThrow('Source revision changed');
  await expect(source.list({ ...pin, commit: other }, signal)).rejects.toThrow('Missing source size');
  await expect(source.read(pin, { ...file('README.md'), blob: pin.commit }, signal)).rejects.toThrow('Source blob mismatch');
});

it('matches committed ignore rules case-sensitively on every host', async () => {
  const rules = '*.md\n!public.md';
  const inventory = await collectInventory({ ...reader,
    list: async () => [file('.gitignore', rules), file('public.md'), file('PUBLIC.md')],
    read: async () => Buffer.from(rules),
  }, pin, signal);
  expect(inventory.files.map(entry => entry.path)).toEqual(['public.md']);
});

it('applies nested negations in directory order only below included parents', async () => {
  const rules = new Map([
    ['!docs/.gitignore', '!public.md\n!open/\n!closed/public.md\n!vendor/public.md'],
    ['!docs/closed/.gitignore', '!public.md'],
    ['!docs/open/.gitignore', '!guide.md'],
    ['.gitignore', '*.md\nclosed/\nopen/'],
  ]);
  const paths = ['!docs/public.md', '!docs/closed/public.md', '!docs/open/guide.md', '!docs/open/hidden.md',
    '!docs/vendor/public.md', 'other/public.md', '!docs/open/code.ts', '!docs/closed/code.ts'];
  const inventory = await collectInventory({ ...reader,
    list: async () => [...rules].map(([path, text]) => file(path, text)).concat(paths.map(path => file(path))),
    read: async (_, entry) => Buffer.from(rules.get(entry.path)!),
  }, pin, signal);
  expect(inventory.files.map(entry => entry.path)).toEqual(['!docs/open/code.ts', '!docs/open/guide.md', '!docs/public.md']);
});

it('applies tracked nested ignores, allowlists and size limits before extraction', async () => {
  const inventory = await collectInventory(reader, pin, signal);
  expect(inventory.files.map(f => f.path)).toEqual(['README.md', 'src/Order.cs']);
  expect(inventory.skipped).toBe(6);
});

it('reports oversized files only after path and ignore checks and never reads them', async () => {
  const sized = (path: string, size: number) => ({ ...file(path), size });
  const rules = file('.gitignore', '*.tmp.ts');
  const accepted = sized('docs/guide.md', 524_288);
  const oversized = sized('docs/large.md', 524_289);
  const list = async () => [rules, accepted, oversized, sized('elsewhere/api.ts', 800_001),
    ...['docs/secret.md', 'vendor/api.ts', 'unsupported.txt', 'ignored.tmp.ts'].map(path => sized(path, 900_002))];
  const read = vi.fn(reader.read), preload = vi.fn();
  const source = { ...reader, list, read, preload };
  const cache = discoveryCache(() => ({ digest: 'empty', groups: [] }));
  const ctx = { owner: { id: 'one' }, id: 'connection', key: 'repository', generation: 1, pin, head: null, reader: source };
  const page = await cache.discover(ctx, signal);
  expect(page).toMatchObject({ oversized: { count: 2, largestBytes: 800_001, maximumBytes: 524_288 }, skipped: 6,
    groups: [{ directory: 'docs', format: 'markdown', files: 1, bytes: 524_288 }] });
  expect(JSON.stringify(page)).not.toMatch(/elsewhere|large\.md|secret|vendor|unsupported|ignored|900002/u);
  const { inventory } = cache.reviewed(ctx, { discovery: page.fingerprint, selected: [0], action: 'index' });
  expect(selectInventory(inventory, [0]).files).toEqual([accepted]);
  expect(await readEligible(source, pin, oversized, signal)).toBeNull();
  expect(preload).toHaveBeenCalledExactlyOnceWith([rules], signal);
  expect(read).toHaveBeenCalledExactlyOnceWith(pin, rules, signal);
});

it.each(['\0binary', 'API_KEY=synthetic-canary-value-123456', '// <auto-generated>'])(
  'rejects unsafe contents before passing bytes to a parser %#', async (text) => {
    expect(await readEligible({ ...reader, read: async () => Buffer.from(text) },
      pin, file('src/test.ts', text), signal)).toBeNull();
  },
);

it('fails closed on cancellation, a forbidden ref, and unavailable access', async () => {
  await expect(collectInventory(reader, pin, AbortSignal.abort())).rejects.toThrow();
  await expect(collectInventory(reader, { ...pin, ref: 'refs/heads/software-factory-information' }, signal))
    .rejects.toThrow();
  await expect(collectInventory({ ...reader, list: async () => { throw new Error('denied'); } }, pin, signal))
    .rejects.toThrow('denied');
});

it('pins only the exact GitHub branch ref without requesting commit patches', async () => {
  const branch = 'release/next+#1';
  const ref = `refs/heads/${branch}`;
  const object = { type: 'commit', sha: pin.commit };
  const get = vi.fn(async (path: string) => path ? { ref, object } : { id: 42, default_branch: branch });
  expect(await githubSource('42', get).pin(signal)).toEqual({ ...pin, ref });
  expect(get.mock.calls.map(([path]) => path)).toEqual(['', '/git/ref/heads/release/next%2B%231']);
  for (const response of [{ ref: `${ref}-other`, object }, { ref, object: { ...object, type: 'tag' } },
    { ref, object: { ...object, sha: 'short' } }]) {
    const source = githubSource('42', async path => path ? response : { id: 42, default_branch: branch });
    await expect(source.pin(signal)).rejects.toThrow();
  }
  for (const invalid of ['../main', 'reviewed ', 'a\nb', 'a..b', 'a.lock/b']) {
    const source = githubSource('42', async path => {
      if (path) throw new Error('Unexpected ref probe');
      return { id: 42, default_branch: invalid };
    });
    await expect(source.pin(signal)).rejects.toThrow('Invalid source ref');
  }
});

it('reports confirmed GitHub write loss without inventing a missing default branch', async () => {
  const get = vi.fn(async () => ({ id: 42, permissions: { push: false } }));
  const observed = vi.fn();
  await expect(githubSource('42', get).pin(signal, observed)).rejects.toMatchObject({ code: 'PROVIDER_ERROR' });
  expect(observed).toHaveBeenCalledExactlyOnceWith({ writable: false });
  expect(get).toHaveBeenCalledOnce();
});

it('pins a non-main GitHub default and refuses a partial tree', async () => {
  const source = githubSource('42', async (path) => {
    if (!path) return { id: 42, default_branch: 'trunk' };
    if (path === '/git/ref/heads/trunk') return { ref: pin.ref, object: { type: 'commit', sha: pin.commit } };
    if (path === `/git/commits/${pin.commit}`) return { sha: pin.commit, tree: { sha: 'b'.repeat(40) } };
    return { tree: [], truncated: true };
  });

  expect(await source.pin(signal)).toEqual(pin);
  await expect(collectInventory(source, pin, signal)).rejects.toThrow();
});

it('reads an exact GitHub blob and skips non-regular entries', async () => {
  const entry = { type: 'blob', mode: '100644', path: 'README.md', sha: 'c'.repeat(40), size: 2 };
  const source = githubSource('42', async path => {
    if (path.startsWith('/git/commits/')) return { sha: pin.commit, tree: { sha: 'b'.repeat(40) } };
    if (path.startsWith('/git/trees/')) return { tree: [entry, { ...entry, mode: '120000' }], truncated: false };
    if (path === `/git/blobs/${entry.sha}`) return { sha: entry.sha, encoding: 'base64', content: 'b2s=' };
    throw new Error('Unexpected read');
  });
  const inventory = await collectInventory(source, pin, signal);
  expect(inventory.files).toHaveLength(1);
  expect(await readEligible(source, pin, inventory.files[0]!, signal)).toBe('ok');
});
it('batches ignored-policy and eligible blobs without a per-file API read', async () => {
  const signal = new AbortController().signal;
  const files = ['.gitignore', 'README.md', 'docs/private.md'].map((path, i) =>
    ({ path, size: i ? 1 : 15, blob: String(i).repeat(40) }));
  const batches: string[][] = [];
  const source = githubSource('42', async () => { throw new Error('No REST blob reads'); }, {
    list: async () => files,
    async batch(items) {
      batches.push(items.map(item => item.path));
      return items.map(item => Buffer.from(item.path === '.gitignore' ? 'docs/private.md' : 'x'));
    },
  });
  const pin = { repositoryId: '42', ref: 'refs/heads/main', commit: 'a'.repeat(40) };
  const inventory = await collectInventory(source, pin, signal);
  await source.preload?.(inventory.files, signal);
  expect(await readEligible(source, pin, inventory.files[0]!, signal)).toBe('x');
  expect(batches).toEqual([['.gitignore'], ['README.md']]);
  const fresh = githubSource('42', async () => { throw new Error('Unexpected REST request'); }, {
    list: async () => { throw new Error('Unexpected rescan'); },
    batch: async items => items.map(file => Buffer.from(file.path === 'README.md' ? 'y' : 'z')),
  });
  expect(await readEligible(fresh, pin, inventory.files[0]!, signal)).toBe('y');
});
