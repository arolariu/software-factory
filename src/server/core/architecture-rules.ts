import { readdirSync, readFileSync } from 'node:fs';
import { join, posix, relative } from 'node:path';
import Type, { type Static } from 'typebox';
import { Value } from 'typebox/value';
import { strictObject } from '../../shared/core/schemas.js';
import { readImports, readStrings } from './architecture-parser.js';

type ArchitectureRuleId =
  | 'max-file-lines'
  | 'unused-limit'
  | 'no-barrel-index'
  | 'wrong-tier'
  | 'uses-test-code'
  | 'no-core-or-shell-to-slices-import'
  | 'uses-assembler'
  | 'missing-fence'
  | 'invalid-fence'
  | 'private-file'
  | 'assembly-only'
  | 'undeclared-slice'
  | 'server-public-file'
  | 'slice-cycle'
  | 'unused-entry'
  | 'unowned-table'
  | 'shared-table'
  | 'foreign-table'
  | 'unknown-table'
  | 'unused-shared-read';

/** One broken rule. */
interface ArchitectureViolation {
  readonly rule: ArchitectureRuleId;
  /** The file, slice, limit or reader of a table that breaks it. Paths are relative to `rootDir`. */
  readonly file: string;
  /** Says what is wrong and what to do next. */
  readonly message: string;
  /** Set for `max-file-lines`. */
  readonly lineCount?: number;
}

interface ScanArchitectureOptions {
  /** Repository root, which contains `src/`. */
  readonly rootDir: string;
  /** The most lines a file may have, if it isn't 1,000. A path ending in `/` covers a folder, and the longest match decides. */
  readonly limits?: Readonly<Record<string, number>>;
  /** Without this, nothing about tables is checked. */
  readonly tables?: {
    /** Every table of the database. */
    readonly names: readonly string[];
    /** Code outside the owner that may still read a table: the tag of a slice, or a file outside the slices. */
    readonly sharedReads: Readonly<Record<string, readonly string[]>>;
  };
}

const MIGRATIONS = 'src/server/core/persistence/migrations.ts';

/** What the SQL does, then the table. A `?` is what the code fills in. */
const TABLE_USE = /\b(INTO|UPDATE(?:\s+OR\s+\w+)?|DELETE\s+FROM|(?:DROP|ALTER)\s+TABLE(?:\s+IF\s+EXISTS)?|(?<!\bDISTINCT\s+)FROM|JOIN)\s+(?:main\.)?["`[]?([\w?]+)/g;

const DEFAULT_LIMITS: Readonly<Record<string, number>> = { 'src/': 1000 };

/** What code of each tier can do instead of using another tier. */
const TIER_ADVICE: Readonly<Record<string, string>> = {
  shared: "Shared code can't use the server or the portal. Move it to the one that needs it.",
  server: "The server can't use the portal. Share code through src/shared/.",
  web: "The portal can't use the server. Share code through src/shared/.",
};

/** The only files that a server slice may offer to other slices. */
const SERVER_PUBLIC: readonly string[] = ['module', 'types'];

/** Code that puts the app together. It may use files that slices don't offer to each other. */
const ASSEMBLERS: Readonly<Record<string, RegExp>> = {
  'server/composition': /^src\/server\/(?:main\.ts$|core\/(?:app\.ts$|composition\/))/,
  'web/composition': /^src\/web\/(?:routes\/|shell\/AppShell\.(?:svelte|test\.ts)$)/,
};

const oneOrMore = Type.Union([Type.String(), Type.Array(Type.String())]);

/** `fence.json`: what others may use of a slice, which slices of its tier it uses itself, and the tables it owns. */
const FenceSchema = strictObject({
  tags: Type.Tuple([Type.String()]),
  exports: Type.Optional(Type.Array(Type.Union([
    Type.String(),
    strictObject({ modules: oneOrMore, accessibleTo: oneOrMore }),
  ]))),
  imports: Type.Optional(Type.Array(Type.String())),
  tables: Type.Optional(Type.Array(Type.String())),
});

/** A file that others may use. */
interface Offer {
  /** Its path inside the slice, without `.ts`. */
  readonly module: string;
  /** The only code that may use it. Without this, every slice may. */
  readonly to?: string;
}

/** A slice, or a folder inside one with a fence of its own. */
interface Area {
  /** `server/runs`, or `server/runs/proofs`. */
  readonly tag: string;
  /** `src/server/slices/runs/`. */
  readonly folder: string;
  readonly offers: readonly Offer[];
  /** The tags of the slices that it uses. */
  readonly imports: readonly string[];
  readonly tables: readonly string[];
}

/** What the imports of the code need from the fences. */
interface UsedEntries {
  readonly offers: Set<Offer>;
  /** The tag of each area, with the tags of the areas that it uses. */
  readonly uses: Map<string, Set<string>>;
}

type Report = (rule: ArchitectureRuleId, file: string, message: string, lineCount?: number) => void;

const isTest = (file: string) => /\.(?:test|test-helper)\.(?:ts|svelte)$/.test(file);
// E2E tests and their helper drive a browser from outside, so they may start the server.
const isE2eTest = (file: string) => /[./]e2e\.(?:test|test-helper)\.ts$/.test(file);
const isSlice = (tag: string) => !(tag in ASSEMBLERS) && tag.split('/').length === 2;
const assemblerOf = (file: string) => Object.keys(ASSEMBLERS).find((tag) => ASSEMBLERS[tag]!.test(file));
const tierOf = (path: string) => /^src\/(\w+)\//.exec(path)?.[1] ?? '';
/** `runs/proofs`, as people call it. */
const nameOf = ({ tag }: Area) => tag.slice(tag.indexOf('/') + 1);

/** Scans `src/` and returns every place that breaks a rule of ADR 0032, sorted by file. */
export function scanArchitectureViolations({ rootDir, limits, tables }: ScanArchitectureOptions): ArchitectureViolation[] {
  const violations: ArchitectureViolation[] = [];
  const report: Report = (rule, file, message, lineCount) => {
    violations.push({ rule, file, message, ...(lineCount !== undefined && { lineCount }) });
  };
  const sources = new Map(readdirSync(join(rootDir, 'src'), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) => join(entry.parentPath, entry.name))
    .map((path) => [relative(rootDir, path).replaceAll('\\', '/'), readFileSync(path, 'utf8')] as const));

  checkFiles(sources, limits, report);
  const areas = readAreas(sources, report);
  // With a fence missing, the other checks would blame code that is fine.
  if (areas) {
    const used = checkImports(sources, areas, report);
    for (const area of areas) checkEntries(area, used, report);
    checkCycles(areas, used, report);
    if (tables) checkTables(sources, areas, tables, report);
  }
  return violations.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** Checks the size of every file, and that none only passes code on. */
function checkFiles(sources: ReadonlyMap<string, string>, given: ScanArchitectureOptions['limits'], report: Report): void {
  const limits = Object.entries({ ...DEFAULT_LIMITS, ...given }).sort(([a], [b]) => b.length - a.length);
  const unused = new Set(Object.keys(given ?? {}));
  for (const [file, text] of sources) {
    if (file.endsWith('/index.ts')) {
      report('no-barrel-index', file, `${file} only passes code on. Import from the files themselves.`);
    }
    if (isTest(file) || !/\.(?:ts|svelte|css)$/.test(file) || file === 'src/web/portal.css') continue;
    const matching = limits.filter(([path]) => (path.endsWith('/') ? file.startsWith(path) : file === path));
    for (const [path] of matching) unused.delete(path);
    const [limit] = matching;
    const lineCount = text.split('\n').length - (text.endsWith('\n') || text === '' ? 1 : 0);
    if (!limit || lineCount <= limit[1]) continue;
    const allowed = limit[0] === file ? 'its limit is' : `${limit[0]} allows`;
    report('max-file-lines', file, `${file} has ${lineCount} lines, but ${allowed} ${limit[1]}. Split it.`, lineCount);
  }
  for (const path of unused) report('unused-limit', path, `No file is at ${path}. Remove its limit. A folder ends in "/".`);
}

/** Finds the slices and reads their fences, the most deeply nested first. Returns nothing if one is missing or wrong. */
function readAreas(sources: ReadonlyMap<string, string>, report: Report): Area[] | undefined {
  const folders = new Set<string>();
  for (const file of sources.keys()) {
    const slice = /^src\/(?:shared|server|web)\/slices\/[^/]+\//.exec(file)?.[0];
    if (slice) folders.add(slice);
    if (!file.endsWith('/fence.json')) continue;
    if (slice) folders.add(`${posix.dirname(file)}/`);
    else report('invalid-fence', file, `${file} isn't valid: it has to be in a slice.`);
  }
  const areas: Area[] = [];
  for (const folder of [...folders].sort((a, b) => b.length - a.length)) {
    const tag = folder.slice('src/'.length, -1).replace('/slices/', '/');
    const path = `${folder}fence.json`;
    const text = sources.get(path);
    const fence = text === undefined ? undefined : parseFence(text, tag);
    if (fence === undefined) {
      report('missing-fence', folder.slice(0, -1), `${folder.slice(0, -1)} has no fence.json. Add one with "tags": ["${tag}"].`);
    } else if (typeof fence === 'string') report('invalid-fence', path, `${path} isn't valid: ${fence}.`);
    else areas.push({ tag, folder, ...fence });
  }
  return areas.length === folders.size ? areas : undefined;
}

/** Returns the fence, or what is wrong with it. */
function parseFence(text: string, tag: string): Omit<Area, 'tag' | 'folder'> | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return (error as SyntaxError).message;
  }
  if (!Value.Check(FenceSchema, value)) {
    const { instancePath, keyword, message } = Value.Errors(FenceSchema, value)[0]!;
    const [entry] = /^\/exports\/\d+/.exec(instancePath) ?? [];
    if (entry) return `${entry} has to be a file name, or an object with "modules" and "accessibleTo"`;
    return `${instancePath || 'it'} ${keyword === 'boolean' ? "isn't allowed" : message}`;
  }
  if (value.tags[0] !== tag) return `its tag has to be "${tag}"`;
  if (value.tables && !tag.startsWith('server/')) return 'only a server slice owns tables';
  return { offers: (value.exports ?? []).flatMap(toOffers), imports: value.imports ?? [], tables: value.tables ?? [] };
}

function toOffers(entry: NonNullable<Static<typeof FenceSchema>['exports']>[number]): Offer[] {
  if (typeof entry === 'string') return [{ module: entry }];
  return [entry.modules].flat().flatMap((module) => [entry.accessibleTo].flat().map((to) => ({ module, to })));
}

/** Checks every import, and returns what the imports need from the fences. */
function checkImports(sources: ReadonlyMap<string, string>, areas: readonly Area[], report: Report): UsedEntries {
  const used: UsedEntries = { offers: new Set(), uses: new Map(areas.map(({ tag }) => [tag, new Set()])) };
  const areaOf = (path: string) => areas.find(({ folder }) => path.startsWith(folder));
  for (const [file, text] of sources) {
    if (!/\.(?:ts|svelte)$/.test(file)) continue;
    const from = areaOf(file);
    const assembler = assemblerOf(file);
    for (const { specifier, typeOnly } of readImports(file, text)) {
      if (!specifier.startsWith('.')) continue;
      const path = posix.join(posix.dirname(file), specifier);
      const target = sources.has(path) ? path : `${path.replace(/\.js$/, '')}.ts`;
      const to = areaOf(target);
      if (reportForbidden(file, target, report) || !to) continue;
      const module = target.slice(to.folder.length).replace(/\.ts$/, '');
      if (from || assembler) checkFences({ file, from, assembler, to, module }, used, report);
      else checkOutsider(file, typeOnly, to, module, report);
    }
  }
  return used;
}

/**
 * Reports an import that no fence can allow, and returns whether it did: an import of another tier, of code for tests,
 * or of the code that assembles the app.
 */
function reportForbidden(file: string, target: string, report: Report): boolean {
  const tier = tierOf(file);
  const targetTier = tierOf(target);
  // Tests may use any tier, except the portal's, because they run in a browser.
  const anyTier = tier === 'web' ? isE2eTest(file) : isTest(file);
  if (tier !== targetTier && targetTier !== 'shared' && targetTier in TIER_ADVICE && !anyTier) {
    const advice = TIER_ADVICE[tier] ?? 'Only shared, server and web belong in src/. Move it into one of them.';
    report('wrong-tier', file, `${file} uses ${target}. ${advice}`);
  } else if (isTest(target) && !isTest(file)) {
    report('uses-test-code', file, `${file} uses ${target}, which is only for tests. Move what it needs out of there.`);
  } else if (assemblerOf(target) && !assemblerOf(file) && !isTest(file)) {
    report('uses-assembler', file, `${file} uses ${target}, which assembles the app. Let it pass in what this file needs.`);
  } else return false;
  return true;
}

/** Checks code that is neither in a slice nor assembles the app. Only the portal's shell may use a slice, for its shared types. */
function checkOutsider(file: string, typeOnly: boolean, to: Area, module: string, report: Report): void {
  const inCore = /^src\/(?:(?:shared|server)\/core|web\/shell)\//.test(file);
  if ((isTest(file) && !inCore) || isE2eTest(file)) return;
  const mayTakeTypes = file.startsWith('src/web/shell/') && tierOf(to.folder) === 'shared';
  if (mayTakeTypes && typeOnly) return;
  const advice = mayTakeTypes
    ? 'The shell may only take types from a shared slice, with "import type".'
    : `Only the code that assembles the app may use slices from outside. ${
      isTest(file) ? 'Move this test there or into the slice.' : 'Let it pass in what this file needs.'}`;
  report('no-core-or-shell-to-slices-import', file, `${file} uses ${nameOf(to)}/${module}. ${advice}`);
}

interface SliceUse {
  readonly file: string;
  readonly from: Area | undefined;
  readonly assembler: string | undefined;
  readonly to: Area;
  readonly module: string;
}

/** Checks a file of one slice, or one that assembles the app, that uses a file of another slice. */
function checkFences({ file, from, assembler, to, module }: SliceUse, used: UsedEntries, report: Report): void {
  // Tests may use anything, and shared code is open to both other tiers.
  if (isTest(file) || tierOf(file) !== tierOf(to.folder) || from === to) return;
  if (from) used.uses.get(from.tag)!.add(to.tag);
  // A folder with a fence of its own may use the slice around it.
  if (from?.folder.startsWith(to.folder)) return;

  const name = `${nameOf(to)}/${module}`;
  const user = assembler ?? from!.tag;
  const offers = to.offers.filter((offer) => offer.module === module);
  const own = offers.find((offer) => offer.to === user);
  const open = offers.find((offer) => offer.to === undefined);
  // An open entry is for slices, so the code that assembles the app is no reason to keep it.
  const needed = own ?? (from && open);
  if (needed) used.offers.add(needed);
  else if (!open) {
    const [rule, reason] = from && offers.some((offer) => offer.to! in ASSEMBLERS)
      ? ['assembly-only', 'is only for the code that assembles the app'] as const
      : ['private-file', `the ${nameOf(to)} slice keeps private`] as const;
    report(rule, file, `${file} uses ${name}, which ${reason}.\n${advise(user, to, module)}`);
  }

  if (from && !from.imports.includes(to.tag)) {
    report('undeclared-slice', file, `${file} uses ${name}, but the ${nameOf(from)} slice doesn't list "${to.tag}".\n` +
      `If it should use it, add it to "imports" in ${from.folder}fence.json.`);
  }
}

/** Says how `user` can get what it wants from `module`. */
function advise(user: string, to: Area, module: string): string {
  if (isSlice(user) && tierOf(to.folder) === 'server' && !SERVER_PUBLIC.includes(module)) {
    return `Ask it through ${nameOf(to)}/module or ${nameOf(to)}/types.`;
  }
  const entry = isSlice(user) ? `"${module}"` : `{ "modules": "${module}", "accessibleTo": "${user}" }`;
  return `Use one of its public files, or add ${entry} to "exports" in ${to.folder}fence.json.`;
}

/** Checks that a fence offers only what it may, and lists nothing that no import needs. */
function checkEntries({ tag, folder, offers, imports }: Area, used: UsedEntries, report: Report): void {
  const path = `${folder}fence.json`;
  for (const offer of offers) {
    const { module, to } = offer;
    if (tag.startsWith('server/') && (to === undefined || isSlice(to)) && !SERVER_PUBLIC.includes(module)) {
      report('server-public-file', path, `${path} offers "${module}" to other slices. A server slice offers only "module" and "types".`);
    } else if (used.offers.has(offer)) continue;
    else if (to) report('unused-entry', path, `${path} offers "${module}" to ${to}, which doesn't use it. Remove that.`);
    else {
      report('unused-entry', path, `${path} opens "${module}" to other ${tierOf(folder)} slices, but none uses it. ` +
        (tierOf(folder) === 'shared' ? 'Remove it.' : 'Remove it, or limit it with "accessibleTo".'));
    }
  }
  for (const other of imports) {
    if (used.uses.get(tag)!.has(other)) continue;
    const reason = other.split('/')[0] === tag.split('/')[0] ? "doesn't use it" : 'only slices of its own tier belong there';
    report('unused-entry', path, `${path} lists "${other}" in "imports", but ${reason}. Remove it.`);
  }
}

/** Reports the first circle of slices, starting from the first slice by name. */
function checkCycles(areas: readonly Area[], used: UsedEntries, report: Report): void {
  const byTag = new Map(areas.map((area) => [area.tag, area]));
  const done = new Set<string>();
  const findCycle = (tag: string, path: readonly string[]): readonly string[] | undefined => {
    if (path.includes(tag)) return [...path.slice(path.indexOf(tag)), tag];
    if (done.has(tag)) return undefined;
    for (const next of used.uses.get(tag)!) {
      const cycle = findCycle(next, [...path, tag]);
      if (cycle) return cycle;
    }
    done.add(tag);
    return undefined;
  };
  for (const tag of [...byTag.keys()].sort()) {
    const cycle = findCycle(tag, []);
    if (!cycle) continue;
    const names = cycle.map((member) => nameOf(byTag.get(member)!));
    report('slice-cycle', `${byTag.get(cycle[0]!)!.folder}fence.json`, `Slices use each other in a circle: ${names.join(' → ')}.\n` +
      'Move what they share into one of them, or into core.');
    return;
  }
}

/** Checks that every table has one owner, and that other code reads it only where that is still allowed. */
function checkTables(
  sources: ReadonlyMap<string, string>,
  areas: readonly Area[],
  { names, sharedReads }: NonNullable<ScanArchitectureOptions['tables']>,
  report: Report,
): void {
  const owners = new Map<string, Area>();
  for (const area of areas) {
    const path = `${area.folder}fence.json`;
    for (const table of area.tables) {
      const other = owners.get(table);
      if (other) report('shared-table', path, `The table "${table}" is in two fences: ${other.tag} and ${area.tag}. Keep it in one.`);
      else if (names.includes(table)) owners.set(table, area);
      else report('unused-entry', path, `${path} lists the table "${table}", which doesn't exist. Remove it.`);
    }
  }
  for (const table of names) {
    if (!owners.has(table)) report('unowned-table', MIGRATIONS, `No slice owns the table "${table}". Add it to "tables" in the fence of the slice that writes it.`);
  }

  const readersOf = new Map(names.map((table) => [table, new Set<string>()]));
  for (const [file, text] of sources) {
    if (!/^src\/server\/.*\.ts$/.test(file) || isTest(file) || file === MIGRATIONS) continue;
    const area = areas.find(({ folder }) => file.startsWith(folder));
    const reader = area?.tag ?? file;
    const { reads, changes, hasUnknown } = readTableUse(text, names);
    if (hasUnknown) {
      report('unknown-table', file, `${file} fills in the table of its SQL, but names no table, so nobody can check who owns it. Name the tables in this file.`);
    }
    const isForeign = (table: string) => owners.has(table) && !file.startsWith(owners.get(table)!.folder);
    const reportForeign = (table: string, verb: 'reads' | 'changes') => {
      report('foreign-table', file, `${file} ${verb} the table "${table}", which belongs to ${owners.get(table)!.tag}.\n${
        area || assemblerOf(file) ? 'Ask that slice through its module.' : 'Let the code that assembles the app pass in what this file needs.'}`);
    };
    for (const table of [...reads].filter(isForeign)) {
      readersOf.get(table)!.add(reader);
      if (!sharedReads[table]?.includes(reader)) reportForeign(table, 'reads');
    }
    for (const table of [...changes].filter(isForeign)) reportForeign(table, 'changes');
  }
  for (const [table, readers] of Object.entries(sharedReads)) {
    for (const reader of readers) {
      if (readersOf.get(table)?.has(reader)) continue;
      report('unused-shared-read', reader, `${reader} no longer reads the table "${table}". Remove it from the list of shared reads.`);
    }
  }
}

interface TableUse {
  readonly reads: ReadonlySet<string>;
  readonly changes: ReadonlySet<string>;
  /** Whether the SQL fills in a table that the file doesn't name. */
  readonly hasUnknown: boolean;
}

/**
 * Finds the `tables` that the SQL in a file reads or changes. If the SQL fills in a part of the name, that is every table
 * that fits. If it fills in the whole name, that is every table that the file names in a string of its own.
 * It doesn't see a table after a comma, keywords in small letters, or SQL put together from several strings.
 */
function readTableUse(text: string, tables: readonly string[]): TableUse {
  const reads = new Set<string>();
  const changes = new Set<string>();
  let hasUnknown = false;
  const strings = readStrings(text);
  const named = tables.filter((table) => strings.includes(table));
  for (const [, keyword, written] of strings.join(';').matchAll(TABLE_USE)) {
    const isFilledIn = /^\?+$/.test(written!);
    const pattern = new RegExp(`^${written!.replaceAll('?', '\\w*')}$`);
    if (isFilledIn && named.length === 0) hasUnknown = true;
    for (const table of isFilledIn ? named : tables.filter((name) => pattern.test(name))) {
      (keyword === 'FROM' || keyword === 'JOIN' ? reads : changes).add(table);
    }
  }
  return { reads, changes, hasUnknown };
}
