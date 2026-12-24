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
  | 'no-web-to-server-import'
  | 'shared-imports-app'
  | 'no-core-or-shell-to-slices-import'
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
  /** The most lines a file may have. A path ending in `/` covers a folder, and the longest match decides. */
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

const DEFAULT_LIMITS: Readonly<Record<string, number>> = { 'src/': 1000 };

/** Code that puts the app together. It may use files that slices don't offer to each other. */
const ASSEMBLERS: Readonly<Record<string, RegExp>> = {
  'server/composition': /^src\/server\/(?:main\.ts$|core\/composition\/)/,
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
  /** Missing if the file is missing or invalid, which is reported on its own. */
  readonly fence?: { readonly offers: readonly Offer[]; readonly imports: readonly string[]; readonly tables: readonly string[] };
}

/** The entries of all fences that some import needs. */
interface UsedEntries {
  readonly offers: Set<Offer>;
  /** `server/jobs server/runs` for a slice and one that it uses. */
  readonly imports: Set<string>;
}

type Report = (rule: ArchitectureRuleId, file: string, message: string, lineCount?: number) => void;

const isTest = (file: string) => /\.(?:test|test-helper)\.ts$/.test(file);
const tierOf = (path: string) => path.split('/')[1];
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
  const used = checkImports(sources, areas, report);
  for (const area of areas) checkEntries(area, used, report);
  checkCycles(areas, report);
  if (tables) checkTables(sources, areas, tables, report);
  return violations.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
}

/** Checks the size of every file, and that none only passes code on. */
function checkFiles(sources: ReadonlyMap<string, string>, given: ScanArchitectureOptions['limits'], report: Report): void {
  const limits = Object.entries(given ?? DEFAULT_LIMITS).sort(([a], [b]) => b.length - a.length);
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

/** Finds the slices and reads their fences, the most deeply nested first. */
function readAreas(sources: ReadonlyMap<string, string>, report: Report): Area[] {
  const folders = new Set<string>();
  for (const file of sources.keys()) {
    const slice = /^src\/(?:shared|server|web)\/slices\/[^/]+\//.exec(file)?.[0];
    if (slice) folders.add(slice);
    if (slice && file.endsWith('/fence.json')) folders.add(`${posix.dirname(file)}/`);
  }
  return [...folders].sort((a, b) => b.length - a.length).map((folder) => {
    const tag = folder.slice('src/'.length, -1).replace('/slices/', '/');
    const path = `${folder}fence.json`;
    const text = sources.get(path);
    if (text === undefined) {
      report('missing-fence', folder.slice(0, -1), `${folder.slice(0, -1)} has no fence.json. Add one with "tags": ["${tag}"].`);
      return { tag, folder };
    }
    const fence = parseFence(text, tag);
    if (typeof fence !== 'string') return { tag, folder, fence };
    report('invalid-fence', path, `${path} isn't valid: ${fence}.`);
    return { tag, folder };
  });
}

/** Returns the fence, or what is wrong with it. */
function parseFence(text: string, tag: string): Required<Area>['fence'] | string {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    return (error as SyntaxError).message;
  }
  if (!Value.Check(FenceSchema, value)) {
    const { instancePath, keyword, message } = Value.Errors(FenceSchema, value)[0]!;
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

/** Checks every import, and returns the fence entries that the imports need. */
function checkImports(sources: ReadonlyMap<string, string>, areas: readonly Area[], report: Report): UsedEntries {
  const used: UsedEntries = { offers: new Set(), imports: new Set() };
  const areaOf = (path: string) => areas.find(({ folder }) => path.startsWith(folder));
  for (const [file, text] of sources) {
    if (!/\.(?:ts|svelte)$/.test(file)) continue;
    for (const { specifier, typeOnly } of readImports(file, text)) {
      if (!specifier.startsWith('.')) continue;
      const target = posix.join(posix.dirname(file), specifier).replace(/\.[jt]s$/, '');
      const to = areaOf(target);
      if (breaksTiers(file, target, report) || !to) continue;
      const from = areaOf(file);
      const assembler = Object.keys(ASSEMBLERS).find((tag) => ASSEMBLERS[tag]!.test(file));
      const module = target.slice(to.folder.length);
      if (from || assembler) checkFences({ file, from, assembler, to, module }, used, report);
      else checkOutsider(file, typeOnly, to, module, report);
    }
  }
  return used;
}

/** Reports code that uses a tier it can't. */
function breaksTiers(file: string, target: string, report: Report): boolean {
  const from = tierOf(file);
  const to = tierOf(target);
  if (from === 'web' && to === 'server' && !file.endsWith('.e2e.test.ts')) {
    report('no-web-to-server-import', file, `${file} uses ${target}. The portal can't use the server. Share code through src/shared/.`);
    return true;
  }
  if (from === 'shared' && (to === 'server' || to === 'web') && !isTest(file)) {
    report('shared-imports-app', file, `${file} uses ${target}. Shared code can't use the server or the portal.`);
    return true;
  }
  return false;
}

/** Checks code that is neither in a slice nor assembles the app. Only the portal's shell may use a slice, for its shared types. */
function checkOutsider(file: string, typeOnly: boolean, to: Area, module: string, report: Report): void {
  const inCore = /^src\/(?:(?:shared|server)\/core|web\/shell)\//.test(file);
  if ((isTest(file) && !inCore) || file.endsWith('.e2e.test.ts')) return;
  if (file.startsWith('src/web/shell/') && typeOnly && tierOf(to.folder) === 'shared') return;
  report('no-core-or-shell-to-slices-import', file, `${file} uses ${nameOf(to)}/${module}. ` +
    'Only the code that assembles the app may use slices from outside.');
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
  // Tests may use anything, shared code is open to both other tiers, and a folder with its own fence may use the slice around it.
  if (isTest(file) || tierOf(file) !== tierOf(to.folder) || from?.folder.startsWith(to.folder)) return;
  if (!to.fence) return;
  const name = `${nameOf(to)}/${module}`;
  const user = assembler ?? from!.tag;
  const offers = to.fence.offers.filter((offer) => offer.module === module);
  const offer = offers.find((candidate) => candidate.to === undefined || candidate.to === user);
  if (offer) used.offers.add(offer);
  else if (from && offers.some((candidate) => candidate.to! in ASSEMBLERS)) {
    report('assembly-only', file, `${file} uses ${name}, which is only for the code that assembles the app.\n${advise(user, to, module)}`);
  } else {
    report('private-file', file, `${file} uses ${name}, which the ${nameOf(to)} slice keeps private.\n${advise(user, to, module)}`);
  }

  if (!from?.fence) return;
  if (from.fence.imports.includes(to.tag)) used.imports.add(`${from.tag} ${to.tag}`);
  else {
    report('undeclared-slice', file, `${file} uses ${name}, but the ${nameOf(from)} slice doesn't list "${to.tag}".\n` +
      `If it should use it, add it to "imports" in ${from.folder}fence.json.`);
  }
}

const isSlice = (tag: string) => !(tag in ASSEMBLERS) && tag.split('/').length === 2;

/** Says how `user` can get what it wants from `module`. */
function advise(user: string, to: Area, module: string): string {
  if (!isSlice(user)) {
    return `Use one of its public files, or add { "modules": "${module}", "accessibleTo": "${user}" } to ${to.folder}fence.json.`;
  }
  if (tierOf(to.folder) === 'server') return `Use ${nameOf(to)}/module or ${nameOf(to)}/types.`;
  return `Use one of its public files, or add "${module}" to ${to.folder}fence.json.`;
}

/** Checks that a fence offers only what it may, and lists nothing that no import needs. */
function checkEntries({ tag, folder, fence }: Area, used: UsedEntries, report: Report): void {
  if (!fence) return;
  const path = `${folder}fence.json`;
  for (const offer of fence.offers) {
    const forSlices = offer.to === undefined || isSlice(offer.to);
    if (tag.startsWith('server/') && isSlice(tag) && forSlices && !['module', 'types'].includes(offer.module)) {
      report('server-public-file', path, `${path} offers "${offer.module}" to other slices. A server slice offers only "module" and "types".`);
    } else if (!used.offers.has(offer)) {
      report('unused-entry', path, `${path} lists "${offer.module}"${offer.to ? ` for ${offer.to}` : ''}, which nothing uses. Remove it.`);
    }
  }
  for (const other of fence.imports) {
    if (!used.imports.has(`${tag} ${other}`)) report('unused-entry', path, `${path} lists "${other}", which nothing uses. Remove it.`);
  }
}

/** Reports the first circle of slices, starting from the first slice by name. */
function checkCycles(areas: readonly Area[], report: Report): void {
  const byTag = new Map(areas.map((area) => [area.tag, area]));
  const done = new Set<string>();
  const findCycle = (tag: string, path: readonly string[]): readonly string[] | undefined => {
    if (path.includes(tag)) return [...path.slice(path.indexOf(tag)), tag];
    if (done.has(tag)) return undefined;
    for (const next of byTag.get(tag)?.fence?.imports ?? []) {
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
    for (const table of area.fence?.tables ?? []) {
      const other = owners.get(table);
      if (other) report('shared-table', path, `The table "${table}" is in two fences: ${other.tag} and ${area.tag}. Keep it in one.`);
      else if (names.includes(table)) owners.set(table, area);
      else report('unused-entry', path, `${path} lists the table "${table}", which doesn't exist. Remove it.`);
    }
  }
  for (const table of names) {
    if (!owners.has(table)) report('unowned-table', MIGRATIONS, `No slice owns the table "${table}". Add it to "tables" in the fence of the slice that writes it.`);
  }

  const unusedReads = new Set(Object.entries(sharedReads).flatMap(([table, readers]) => readers.map((reader) => `${reader} ${table}`)));
  const allowedReads = new Set(unusedReads);
  for (const [file, text] of sources) {
    if (!/^src\/server\/.*\.ts$/.test(file) || isTest(file) || file === MIGRATIONS) continue;
    const reader = areas.find(({ folder }) => file.startsWith(folder))?.tag ?? file;
    for (const { table, verb } of readTableUse(text)) {
      const owner = owners.get(table);
      if (!owner || file.startsWith(owner.folder)) continue;
      const read = `${reader} ${table}`;
      if (verb === 'reads' && allowedReads.has(read)) {
        unusedReads.delete(read);
        continue;
      }
      report('foreign-table', file, `${file} ${verb} the table "${table}", which belongs to ${owner.tag}.\nAsk that slice through its module.`);
    }
  }
  for (const read of unusedReads) {
    const [reader, table] = read.split(' ') as [string, string];
    report('unused-shared-read', reader, `${reader} no longer reads the table "${table}". Remove it from the list of shared reads.`);
  }
}

/**
 * Returns each table that the SQL in a file reads or changes, once per verb. SQL keywords are always in capitals here.
 * If the SQL fills in the table, it can be any table that the file names in a string of its own.
 */
function readTableUse(text: string): { readonly table: string; readonly verb: 'reads' | 'changes' }[] {
  const reads = new Set<string>();
  const changes = new Set<string>();
  const strings = readStrings(text);
  for (const [, keyword, table] of strings.join(';').matchAll(/\b(INTO|UPDATE|DELETE\s+FROM|FROM|JOIN)\s+(\w+|\?)/g)) {
    const found = keyword === 'FROM' || keyword === 'JOIN' ? reads : changes;
    for (const name of table === '?' ? strings : [table!]) found.add(name);
  }
  return [
    ...[...reads].map((table) => ({ table, verb: 'reads' as const })),
    ...[...changes].map((table) => ({ table, verb: 'changes' as const })),
  ];
}
