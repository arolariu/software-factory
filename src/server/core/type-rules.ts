import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';

/** Machine-readable rule identifiers emitted by {@link scanTypeViolations}. */
export type TypeRuleId = 'duplicate-name' | 'duplicate-shape' | 'unused-export' | 'renamed-type' | 'unchecked-json';

/** Single problem with how a type is defined, exported or used. */
export interface TypeViolation {
  readonly rule: TypeRuleId;
  /**
   * Stable across line changes: type names or `file#function`, sorted and joined with ` = `.
   * Further violations of a rule with the same subject end in ` (2)`, ` (3)` and so on.
   */
  readonly subject: string;
  /**
   * `file:line` of every definition or call involved, relative to `rootDir`.
   * Violations with a numbered subject each list the locations of the whole group.
   */
  readonly locations: readonly string[];
  /** Actionable description that names the fix. */
  readonly message: string;
}

/** Violation that is accepted for a stated reason. */
export interface TypeRuleException {
  readonly rule: TypeRuleId;
  readonly subject: string;
  /** Every file of the violation, relative to `rootDir`. In other files the exception does not apply. */
  readonly files: readonly string[];
  /** Must not be blank. */
  readonly reason: string;
}

type TypeDeclaration = ts.InterfaceDeclaration | ts.TypeAliasDeclaration | ts.ClassDeclaration;

interface ExportedType {
  /** Name other files import, which can differ from the name of the declaration. */
  readonly name: string;
  readonly symbol: ts.Symbol;
  readonly declaration: TypeDeclaration;
}

interface Project {
  readonly rootDir: string;
  readonly options: ts.CompilerOptions;
  readonly checker: ts.TypeChecker;
  /** Production `.ts` files, without `.d.ts` files. */
  readonly files: readonly ts.SourceFile[];
  /** `.d.ts` files. Their names are set by the framework, so only their uses of other types count. */
  readonly declarationFiles: readonly ts.SourceFile[];
  /** Svelte components and tests, which are only parsed, without type checking. */
  readonly parsedFiles: readonly string[];
  /** Every type exported by the file that declares it. */
  readonly types: ReadonlyMap<ts.Symbol, ExportedType>;
}

const EXCEPTIONS_FILE = 'src/server/core/type-rules.exceptions.ts';
const OR_EXCEPTION = `or add an exception with a reason to ${EXCEPTIONS_FILE}`;
const MOVE_TO_SHARED = 'Server and portal code cannot import each other: move the type to schemas.ts of its slice under src/shared/slices/ ' +
  '(constants.ts for a set of values) and import it from there on both sides';
const MIN_SHAPE_FIELDS = 3;
const REPOSITORY_ROOT = resolve(import.meta.dirname, '../../..');

const isTestFile = (fileName: string): boolean => /\.(?:test|test-helper)\.ts$/.test(fileName);

const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

const keyOf = ({ rule, subject }: TypeViolation | TypeRuleException): string => `${rule} ${subject}`;

const joinNames = (...names: readonly string[]): string => [...names].sort(byCodeUnit).join(' = ');

/** Returns the files of a violation, sorted and without line numbers. */
export function filesOf({ locations }: TypeViolation): string[] {
  return [...new Set(locations.map((location) => location.replace(/:\d+$/, '')))].sort(byCodeUnit);
}

function toDisplayPath(rootDir: string, fileName: string): string {
  return relative(rootDir, fileName).replaceAll('\\', '/');
}

function locate(project: Project, node: ts.Node): string {
  const file = node.getSourceFile();
  const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  return `${toDisplayPath(project.rootDir, file.fileName)}:${line}`;
}

/** Whether the types are in server and portal code, and none is in shared code, which both can import. */
function needsSharedHome(project: Project, types: readonly ExportedType[]): boolean {
  const layers = new Set(types.map(({ declaration }) => toDisplayPath(project.rootDir, declaration.getSourceFile().fileName).split('/')[1]));
  return layers.has('server') && layers.has('web') && !layers.has('shared');
}

function resolveAlias(checker: ts.TypeChecker, symbol: ts.Symbol): ts.Symbol {
  return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
}

function isTypeDeclaration(node: ts.Node): node is TypeDeclaration {
  return ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node) || ts.isClassDeclaration(node);
}

function exportsOf(checker: ts.TypeChecker, file: ts.SourceFile): readonly ts.Symbol[] {
  const module = checker.getSymbolAtLocation(file);
  return module === undefined ? [] : checker.getExportsOfModule(module);
}

function walk(node: ts.Node, visit: (node: ts.Node) => void): void {
  visit(node);
  ts.forEachChild(node, (child) => walk(child, visit));
}

/** Parsed dependency files, kept because the tests of this check scan many small trees. */
const dependencyFiles = new Map<string, ts.SourceFile | undefined>();

function createHost(options: ts.CompilerOptions): ts.CompilerHost {
  const host = ts.createCompilerHost(options);
  const parse = host.getSourceFile;
  host.getSourceFile = (fileName, ...rest) => {
    if (!fileName.includes('/node_modules/')) return parse(fileName, ...rest);
    if (!dependencyFiles.has(fileName)) dependencyFiles.set(fileName, parse(fileName, ...rest));
    return dependencyFiles.get(fileName);
  };
  return host;
}

function loadProject(rootDir: string): Project {
  const configPath = join(REPOSITORY_ROOT, 'tsconfig.server.json');
  const config = ts.parseJsonConfigFileContent(
    ts.readConfigFile(configPath, ts.sys.readFile).config, ts.sys, REPOSITORY_ROOT, undefined, configPath,
  );
  const fileNames = ts.sys.readDirectory(join(rootDir, 'src'), ['.ts', '.svelte']).map((name) => resolve(name));
  const isProduction = (name: string): boolean => name.endsWith('.ts') && !isTestFile(name);
  const production = fileNames.filter(isProduction);
  const options: ts.CompilerOptions = {
    ...config.options,
    incremental: false,
    // The portal is resolved like this. It also accepts every relative import that is valid in server code.
    module: ts.ModuleKind.ESNext,
    moduleResolution: ts.ModuleResolutionKind.Bundler,
    // A copied type that writes `field?: T | undefined` instead of `field?: T` is still a copy.
    exactOptionalPropertyTypes: false,
    lib: ['lib.es2024.d.ts', 'lib.dom.d.ts', 'lib.dom.iterable.d.ts'],
  };
  const program = ts.createProgram(production, options, createHost(options));
  const checker = program.getTypeChecker();
  const sources = production.map((name) => program.getSourceFile(name)!);
  const files = sources.filter((file) => !file.isDeclarationFile);
  const types = new Map<ts.Symbol, ExportedType>();
  for (const file of files) {
    for (const exported of exportsOf(checker, file)) {
      const symbol = resolveAlias(checker, exported);
      const declaration = symbol.declarations?.find(isTypeDeclaration);
      if (declaration?.getSourceFile() !== file) continue;
      if (exported.name === symbol.name || !types.has(symbol)) types.set(symbol, { name: exported.name, symbol, declaration });
    }
  }
  return {
    rootDir, options, checker, files, types,
    declarationFiles: sources.filter((file) => file.isDeclarationFile),
    parsedFiles: fileNames.filter((name) => !isProduction(name)),
  };
}

/** What a file takes from another module. `path` is `['Thing']` for `Thing`, and empty for the whole module. */
interface ModuleReference {
  readonly specifier: string;
  readonly path: readonly string[];
}

interface ModuleNames {
  readonly used: readonly ModuleReference[];
  /** Re-exports with the name they get here, which is `*` for `export *`. */
  readonly passedOn: readonly (readonly [name: string, from: ModuleReference])[];
}

/** Whether `node` is only listed in an import or export, which is not a use. */
function isImportOrExportName({ parent }: ts.Identifier): boolean {
  return ts.isImportClause(parent) || ts.isImportSpecifier(parent) || ts.isExportSpecifier(parent) || ts.isExportAssignment(parent);
}

/** Whether `node` refers to a variable or type, rather than naming a declaration or a property. */
function isReference(node: ts.Identifier): boolean {
  const { parent } = node;
  if (isImportOrExportName(node) || ts.isImportTypeNode(parent)) return false;
  if (ts.isShorthandPropertyAssignment(parent)) return true;
  const { name, propertyName, right } = parent as { name?: ts.Node; propertyName?: ts.Node; right?: ts.Node };
  return name !== node && propertyName !== node && !(ts.isQualifiedName(parent) && right === node);
}

/** Returns `a.b.c` for the `a` in `a.b.c`, and `name` itself for any other reference. */
function dottedName(node: ts.Node, name: string): string {
  const { parent } = node;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === node) return dottedName(parent, `${name}.${parent.name.text}`);
  if (ts.isQualifiedName(parent) && parent.left === node) return dottedName(parent, `${name}.${parent.right.text}`);
  return name;
}

/** Reads `Thing` in `const { Thing } = source` and `({ Thing: local } = source)`. `from` is the pattern or the assigned source. */
function destructuredProperty(node: ts.Node): { key: string; from: ts.Node } | undefined {
  if (!ts.isBindingElement(node) && !ts.isPropertyAssignment(node) && !ts.isShorthandPropertyAssignment(node)) return undefined;
  const key = (ts.isBindingElement(node) && node.propertyName) || node.name;
  if (!ts.isIdentifier(key) && !ts.isStringLiteralLike(key)) return undefined;
  if (ts.isBindingElement(node)) return { key: key.text, from: node.parent };
  const assignment = node.parent.parent;
  const isTarget = ts.isBinaryExpression(assignment) && assignment.left === node.parent;
  return isTarget ? { key: key.text, from: assignment.right } : undefined;
}

/** Returns `./a.js` for `await import('./a.js')`, with or without parentheses. */
function dynamicImport(node: ts.Node | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (ts.isParenthesizedExpression(node) || ts.isAwaitExpression(node)) return dynamicImport(node.expression);
  const [specifier] = ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword ? node.arguments : [];
  return specifier && ts.isStringLiteralLike(specifier) ? specifier.text : undefined;
}

/**
 * Lists the names a module uses and passes on, from its syntax tree alone.
 * `markup` is the rest of a Svelte file, in which every word counts as a reference.
 */
function readModuleNames(file: ts.SourceFile, markup = ''): ModuleNames {
  // Lists, because the two scripts of a Svelte file can use one name for different imports.
  const imports: [local: string, from: ModuleReference][] = [];
  const localExports: [name: string, local: string][] = [];
  const passedOn: [name: string, from: ModuleReference][] = [];
  const used: ModuleReference[] = [];
  const references = new Set<string>(markup.match(/[\w$]+(?:\.[\w$]+)*/g));

  for (const statement of file.statements) {
    if (ts.isImportDeclaration(statement)) {
      const specifier = (statement.moduleSpecifier as ts.StringLiteral).text;
      const { name, namedBindings } = statement.importClause ?? {};
      if (name) imports.push([name.text, { specifier, path: ['default'] }]);
      if (namedBindings && ts.isNamespaceImport(namedBindings)) imports.push([namedBindings.name.text, { specifier, path: [] }]);
      else for (const { name: local, propertyName = local } of namedBindings?.elements ?? []) imports.push([local.text, { specifier, path: [propertyName.text] }]);
    } else if (ts.isExportAssignment(statement) && ts.isIdentifier(statement.expression)) {
      localExports.push(['default', statement.expression.text]);
    } else if (ts.isExportDeclaration(statement)) {
      const { exportClause } = statement;
      const specifier = (statement.moduleSpecifier as ts.StringLiteral | undefined)?.text;
      if (exportClause && ts.isNamedExports(exportClause)) {
        for (const { name, propertyName = name } of exportClause.elements) {
          if (specifier === undefined) localExports.push([name.text, propertyName.text]);
          else passedOn.push([name.text, { specifier, path: [propertyName.text] }]);
        }
      } else {
        passedOn.push([exportClause?.name.text ?? '*', { specifier: specifier!, path: [] }]);
      }
    }
  }

  walk(file, (node) => {
    if (ts.isIdentifier(node)) {
      if (isReference(node)) references.add(dottedName(node, node.text));
    } else if (ts.isPropertyAccessExpression(node)) {
      const specifier = dynamicImport(node.expression);
      if (specifier !== undefined) used.push({ specifier, path: [node.name.text] });
    } else if (ts.isImportTypeNode(node) && node.qualifier && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      used.push({ specifier: node.argument.literal.text, path: node.qualifier.getText(file).split('.') });
    } else if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const specifier = dynamicImport(node.initializer);
      if (specifier !== undefined) imports.push([node.name.text, { specifier, path: [] }]);
    } else {
      const property = destructuredProperty(node);
      if (property === undefined) return;
      const { key, from } = property;
      const source = ts.isObjectBindingPattern(from) && ts.isVariableDeclaration(from.parent) ? from.parent.initializer : from;
      const specifier = dynamicImport(source);
      if (specifier !== undefined) used.push({ specifier, path: [key] });
      else if (source && ts.isIdentifier(source)) references.add(`${source.text}.${key}`);
    }
  });
  for (const [, specifier, name] of markup.matchAll(/\bimport\(\s*['"]([^'"]+)['"]\s*\)\s*\.\s*([\w$]+)/g)) used.push({ specifier: specifier!, path: [name!] });

  const importsByName = Map.groupBy(imports, ([local]) => local);
  for (const [name, local] of localExports) {
    for (const [, from] of importsByName.get(local) ?? []) passedOn.push([name, from]);
  }
  for (const reference of references) {
    const [name, ...members] = reference.split('.');
    // Svelte reads the store `a` as `$a`.
    for (const local of new Set([name!, name!.replace(/^\$/, '')])) {
      for (const [, { specifier, path }] of importsByName.get(local) ?? []) used.push({ specifier, path: [...path, ...members] });
    }
  }
  return { used, passedOn };
}

/** Parses a test or the scripts of a Svelte component. Attribute values such as `generics="T extends Map<A, B>"` can contain `>`. */
function parseModuleNames(fileName: string): ModuleNames {
  const text = readFileSync(fileName, 'utf8');
  const options: ts.CreateSourceFileOptions = { languageVersion: ts.ScriptTarget.ESNext, jsDocParsingMode: ts.JSDocParsingMode.ParseNone };
  const parse = (script: string): ts.SourceFile => ts.createSourceFile(`${fileName}.ts`, script, options, true);
  if (!fileName.endsWith('.svelte')) return readModuleNames(parse(text));
  const scripts: string[] = [];
  const markup = text.replaceAll(
    /<!--[\s\S]*?-->|(<script(?:"[^"]*"|'[^']*'|[^"'>])*>)([\s\S]*?)<\/script\s*>/g,
    (_match, tag: string | undefined, script: string | undefined) => {
      scripts.push(script ?? '');
      return tag ?? '';
    },
  );
  return readModuleNames(parse(scripts.join('\n')), markup);
}

function findUsedTypes(project: Project): ReadonlySet<ts.Symbol> {
  const { checker, options, parsedFiles, types } = project;
  const checkedFiles = [...project.files, ...project.declarationFiles];
  const used = new Set<ts.Symbol>();
  const typeNames = new Set([...types.values()].map((type) => type.name));

  for (const file of checkedFiles) {
    const importedNames = new Set<string>();
    walk(file, (node) => {
      if ((ts.isImportSpecifier(node) || ts.isImportClause(node)) && node.name) importedNames.add(node.name.text);
      if (!ts.isIdentifier(node) || isImportOrExportName(node)) return;
      if (!typeNames.has(node.text) && !importedNames.has(node.text)) return;
      // In `const { Thing } = await import('./a.js')` the name declares a local variable; its export is the property.
      // In `{ Thing: Local }` the export is `Thing`, which is visited on its own.
      const found = ts.isBindingElement(node.parent) && node.parent.name === node && !node.parent.propertyName
        ? checker.getTypeAtLocation(node.parent.parent).getProperty(node.text)
        : checker.getSymbolAtLocation(node);
      const type = found && types.get(resolveAlias(checker, found));
      if (type !== undefined && type.declaration.getSourceFile() !== file) used.add(type.symbol);
    });
  }

  const filesByName = new Map(checkedFiles.map((file) => [resolve(file.fileName), file]));
  const namesByFile = new Map(parsedFiles.map((fileName) => [fileName, parseModuleNames(fileName)]));
  const cache = ts.createModuleResolutionCache(project.rootDir, (name) => name, options);
  const visited = new Set<string>();

  function resolveModule(fileName: string, specifier: string): string | undefined {
    const exact = resolve(dirname(fileName), specifier);
    if (namesByFile.has(exact)) return exact;
    const { resolvedModule } = ts.resolveModuleName(specifier, fileName, options, ts.sys, cache);
    return resolvedModule && resolve(resolvedModule.resolvedFileName);
  }

  /** Marks the exports on the way to a reference as used, also when tests or Svelte files pass them on. */
  function markUsed(fileName: string, { specifier, path }: ModuleReference): void {
    const key = [dirname(fileName), specifier, ...path].join('\n');
    if (!specifier.startsWith('.') || visited.has(key)) return;
    visited.add(key);
    const target = resolveModule(fileName, specifier);
    if (target === undefined) return;
    const [first, ...rest] = path;
    for (const [name, from] of namesByFile.get(target)?.passedOn ?? []) {
      if (name === first) markUsed(target, { specifier: from.specifier, path: [...from.path, ...rest] });
      else if (name === '*') markUsed(target, { specifier: from.specifier, path });
    }
    const file = filesByName.get(target);
    let symbol = file && checker.getSymbolAtLocation(file);
    for (const name of path) {
      const member = symbol && symbol.flags & ts.SymbolFlags.Module ? checker.tryGetMemberInModuleExports(name, symbol) : undefined;
      if (member === undefined) return;
      symbol = resolveAlias(checker, member);
      used.add(symbol);
    }
  }

  for (const [fileName, names] of namesByFile) {
    for (const reference of names.used) markUsed(fileName, reference);
  }
  // The type checker cannot follow an import from a Svelte file.
  for (const file of checkedFiles.filter(({ text }) => /\.svelte['"]/.test(text))) {
    for (const reference of readModuleNames(file).used) {
      if (reference.specifier.endsWith('.svelte')) markUsed(file.fileName, reference);
    }
  }
  return used;
}

function findUnusedExports(project: Project): TypeViolation[] {
  const used = findUsedTypes(project);
  return [...project.types.values()]
    .filter(({ symbol, declaration }) => !used.has(symbol) && !ts.isClassDeclaration(declaration))
    .map(({ name, declaration }) => ({
      rule: 'unused-export',
      subject: name,
      locations: [locate(project, declaration)],
      message: `No other file uses \`${name}\`. Remove its \`export\` and any re-export, delete it if its own file does not use it either, ${OR_EXCEPTION}.`,
    }));
}

function findDuplicateNames(project: Project): TypeViolation[] {
  const byName = Map.groupBy(project.types.values(), (type) => type.name);
  return [...byName].flatMap(([name, types]) => {
    const locations = types.map((type) => locate(project, type.declaration));
    const fix = needsSharedHome(project, types) ? MOVE_TO_SHARED : 'Keep one and import it';
    return types.slice(1).map((): TypeViolation => ({
      rule: 'duplicate-name',
      subject: name,
      locations,
      message: `${types.length} files export a type named \`${name}\`. ${fix}, rename the one that means something else, ${OR_EXCEPTION}.`,
    }));
  });
}

function unwrapParentheses(node: ts.TypeNode): ts.TypeNode {
  return ts.isParenthesizedTypeNode(node) ? unwrapParentheses(node.type) : node;
}

/** Returns the type reference that is the whole body of an alias or of an interface without members. */
function wholeReference(node: ts.InterfaceDeclaration | ts.TypeAliasDeclaration): ts.Node | undefined {
  let reference: ts.Node;
  let typeArguments: readonly ts.TypeNode[];
  if (ts.isInterfaceDeclaration(node)) {
    const parents = node.heritageClauses?.[0]?.types ?? [];
    if (node.members.length > 0 || parents.length !== 1) return undefined;
    reference = parents[0]!.expression;
    typeArguments = parents[0]!.typeArguments ?? [];
  } else {
    const body = unwrapParentheses(node.type);
    if (ts.isTypeReferenceNode(body)) reference = body.typeName;
    else if (ts.isImportTypeNode(body) && !body.isTypeOf && body.qualifier) reference = body.qualifier;
    else return undefined;
    typeArguments = body.typeArguments ?? [];
  }
  const own = (node.typeParameters ?? []).map((parameter) => parameter.name.text);
  const passed = typeArguments.map((argument) => argument.getText());
  return own.join() === passed.join() ? reference : undefined;
}

/** Finds aliases, empty interfaces and `export { A as B }` that only give an exported type another name. */
function findRenames(project: Project): { violations: TypeViolation[]; renamed: ReadonlySet<ts.Symbol> } {
  const { checker, types } = project;
  const violations: TypeViolation[] = [];
  const renamed = new Set<ts.Symbol>();

  function report(name: ts.Node, reference: ts.Node): boolean {
    const symbol = checker.getSymbolAtLocation(reference);
    const original = symbol && types.get(resolveAlias(checker, symbol));
    if (original === undefined) return false;
    const path = toDisplayPath(project.rootDir, original.declaration.getSourceFile().fileName);
    const isPrivateName = original.name === name.getText() && original.declaration.getSourceFile() === name.getSourceFile();
    const originalName = isPrivateName ? original.symbol.name : original.name;
    violations.push({
      rule: 'renamed-type',
      subject: joinNames(name.getText(), originalName),
      locations: [locate(project, name), locate(project, original.declaration)],
      message: isPrivateName
        ? `\`${originalName}\` is private and exported only as \`${original.name}\`. Rename its declaration to \`${original.name}\` and export that, ${OR_EXCEPTION}.`
        : `\`${name.getText()}\` only renames \`${originalName}\`. Use \`${originalName}\` from ${path}, ${OR_EXCEPTION}.`,
    });
    return true;
  }

  for (const file of project.files) {
    walk(file, (node) => {
      if (ts.isExportSpecifier(node) && node.propertyName) {
        report(node.name, node.name);
      } else if (ts.isInterfaceDeclaration(node) || ts.isTypeAliasDeclaration(node)) {
        const reference = wholeReference(node);
        if (reference && report(node.name, reference)) renamed.add(checker.getSymbolAtLocation(node.name)!);
      }
    });
  }
  return { violations, renamed };
}

function isSchemaDerived({ declaration }: ExportedType): boolean {
  if (!ts.isTypeAliasDeclaration(declaration)) return false;
  const body = unwrapParentheses(declaration.type);
  return ts.isTypeReferenceNode(body) && /^(?:\w+\.)?Static$/.test(body.typeName.getText());
}

function constituents(type: ts.Type): readonly ts.Type[] {
  return type.isUnion() ? type.types : [type];
}

function isFunction(type: ts.Type): boolean {
  return type.getCallSignatures().length > 0 || type.getConstructSignatures().length > 0;
}

/** Returns the sorted field names of a data type, or undefined when the shape rule does not apply to it. */
function dataFields(checker: ts.TypeChecker, type: ts.Type): string | undefined {
  const names = new Set<string>();
  for (const part of constituents(type)) {
    const isObject = (part.flags & (ts.TypeFlags.Object | ts.TypeFlags.Intersection)) !== 0;
    if (!isObject || isFunction(part) || checker.isArrayLikeType(part)) return undefined;
    for (const field of checker.getPropertiesOfType(part)) {
      if (constituents(checker.getTypeOfSymbol(field)).some(isFunction)) return undefined;
      names.add(field.name);
    }
  }
  return names.size < MIN_SHAPE_FIELDS ? undefined : [...names].sort(byCodeUnit).join();
}

function findDuplicateShapes(project: Project, renamed: ReadonlySet<ts.Symbol>): TypeViolation[] {
  const { checker } = project;
  const candidates = [...project.types.values()].flatMap((exported) => {
    const { symbol, declaration } = exported;
    if (ts.isClassDeclaration(declaration) || declaration.typeParameters || renamed.has(symbol)) return [];
    const type = checker.getDeclaredTypeOfSymbol(symbol);
    const fields = dataFields(checker, type);
    return fields === undefined ? [] : [{ exported, type, fields, derived: isSchemaDerived(exported) }];
  });

  const violations: TypeViolation[] = [];
  for (const group of Map.groupBy(candidates, (candidate) => candidate.fields).values()) {
    for (const [index, a] of group.entries()) {
      for (const b of group.slice(index + 1)) {
        if (a.derived && b.derived) continue;
        if (!checker.isTypeAssignableTo(a.type, b.type) || !checker.isTypeAssignableTo(b.type, a.type)) continue;
        const [keep, copy] = b.derived ? [b.exported, a.exported] : [a.exported, b.exported];
        const fix = needsSharedHome(project, [keep, copy])
          ? MOVE_TO_SHARED
          : `Use \`${keep.name}\` from ${toDisplayPath(project.rootDir, keep.declaration.getSourceFile().fileName)}`;
        violations.push({
          rule: 'duplicate-shape',
          subject: joinNames(keep.name, copy.name),
          locations: [locate(project, keep.declaration), locate(project, copy.declaration)],
          message: `\`${copy.name}\` has the same fields as \`${keep.name}\`. ${fix}, ${OR_EXCEPTION}.`,
        });
      }
    }
  }
  return violations;
}

function isUnknown(type: ts.Type | undefined): boolean {
  return type !== undefined && (type.flags & ts.TypeFlags.Unknown) !== 0;
}

const PASS_THROUGH_OPERATORS = new Set([
  ts.SyntaxKind.QuestionQuestionToken, ts.SyntaxKind.BarBarToken, ts.SyntaxKind.AmpersandAmpersandToken,
]);

/** Returns the outermost expression that can have `node` itself as its value. */
function skipWrappers(node: ts.Expression): ts.Expression {
  const { parent } = node;
  const passesThrough = ts.isParenthesizedExpression(parent) || ts.isSatisfiesExpression(parent) || ts.isNonNullExpression(parent) ||
    (ts.isConditionalExpression(parent) && parent.condition !== node) ||
    (ts.isBinaryExpression(parent) && PASS_THROUGH_OPERATORS.has(parent.operatorToken.kind));
  return passesThrough ? skipWrappers(parent as ts.Expression) : node;
}

/** Decides whether a value from `JSON.parse` is discarded or first treated as `unknown`. */
function isTreatedAsUnknown(checker: ts.TypeChecker, parsed: ts.Expression): boolean {
  const value = skipWrappers(parsed);
  const { parent } = value;
  if (ts.isExpressionStatement(parent)) return true;
  if (ts.isSpreadAssignment(parent) || ts.isSpreadElement(parent)) return false;
  const target = checker.getContextualType(value);
  if (target === undefined) {
    // The elements of a literal have no expected type of their own when the whole literal is `unknown`.
    if (ts.isArrayLiteralExpression(parent)) return isTreatedAsUnknown(checker, parent);
    return ts.isPropertyAssignment(parent) && isTreatedAsUnknown(checker, parent.parent);
  }
  if (!isUnknown(target)) return false;
  if (!ts.isAssertionExpression(parent)) return true;
  // `JSON.parse(x) as unknown as T` is still an unchecked cast.
  const outer = skipWrappers(parent).parent;
  return !ts.isAssertionExpression(outer) || isUnknown(checker.getTypeFromTypeNode(outer.type));
}

/** Names the nearest named function around `node`, or `module` for top-level code. */
export function enclosingFunction(node: ts.Node): string {
  for (let current = node; !ts.isSourceFile(current); current = current.parent) {
    if (ts.isConstructorDeclaration(current)) return 'constructor';
    if (!ts.isFunctionLike(current)) continue;
    const named = current.name ?? (ts.isVariableDeclaration(current.parent) || ts.isPropertyAssignment(current.parent)
      ? current.parent.name
      : undefined);
    if (named) return named.getText();
  }
  return 'module';
}

function isJsonObject(checker: ts.TypeChecker, node: ts.Node): boolean {
  return checker.getTypeAtLocation(node).symbol?.name === 'JSON';
}

/** Recognizes `JSON.parse` and `JSON['parse']`. */
function isJsonParse(checker: ts.TypeChecker, node: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'parse' && isJsonObject(checker, node.expression);
  if (!ts.isElementAccessExpression(node)) return false;
  const key = checker.getTypeAtLocation(node.argumentExpression);
  return key.isStringLiteral() && key.value === 'parse' && isJsonObject(checker, node.expression);
}

/** Recognizes `parse` in `const { parse } = JSON` and `({ parse } = JSON)`, also when it gets another name. */
function isParseTakenFromJson(checker: ts.TypeChecker, node: ts.Node): boolean {
  const property = destructuredProperty(node);
  return property?.key === 'parse' && isJsonObject(checker, property.from);
}

function findUncheckedJson(project: Project): TypeViolation[] {
  const violations: TypeViolation[] = [];
  for (const file of project.files) {
    const path = toDisplayPath(project.rootDir, file.fileName);
    if (!/^src\/(?:server|shared)\//.test(path)) continue;
    walk(file, (node) => {
      const isTaken = isParseTakenFromJson(project.checker, node);
      if (!isTaken && !isJsonParse(project.checker, node)) return;
      const isCall = ts.isCallExpression(node.parent) && node.parent.expression === node;
      if (isCall && isTreatedAsUnknown(project.checker, node.parent)) return;
      const problem = isTaken
        ? '`parse` is taken from `JSON`, which hides its calls from this check. Call `JSON.parse` directly and assign the result to `unknown`'
        : '`JSON.parse` returns unchecked data. Assign it to `unknown` and check it before giving it a type';
      violations.push({
        rule: 'unchecked-json',
        subject: `${path}#${enclosingFunction(node)}`,
        locations: [locate(project, node)],
        message: `${problem}, ${OR_EXCEPTION}.`,
      });
    });
  }
  return violations;
}

function sortViolations(violations: readonly TypeViolation[]): TypeViolation[] {
  return violations.toSorted((a, b) => byCodeUnit(a.rule, b.rule) || byCodeUnit(a.subject, b.subject));
}

/**
 * Numbers violations that would share a rule and subject, so that every extra copy or read counts.
 * The numbers follow source order, not age, so each violation lists the locations of the whole group.
 */
function numberSubjects(violations: readonly TypeViolation[]): TypeViolation[] {
  return [...Map.groupBy(violations, keyOf).values()].flatMap((group) => {
    if (group.length === 1) return group;
    const locations = [...new Set(group.flatMap((violation) => violation.locations))];
    return group.map((violation, index) => ({
      ...violation,
      subject: index === 0 ? violation.subject : `${violation.subject} (${index + 1})`,
      locations,
      message: `${violation.message} ${group.length} violations share this subject. Some may already be accepted: check every location and fix the new one.`,
    }));
  });
}

/** Explains why an exception does not apply to the violation with its rule and subject. */
function exceptionProblem({ files, reason }: TypeRuleException, violation: TypeViolation): string | undefined {
  if (reason.trim() === '') return `Its exception in ${EXCEPTIONS_FILE} has no reason.`;
  return [...files].sort(byCodeUnit).join() === filesOf(violation).join()
    ? undefined
    : `Its exception in ${EXCEPTIONS_FILE} is for ${files.join(', ')}.`;
}

/**
 * Scans the production TypeScript under `rootDir/src` and returns every violation, sorted by rule and subject:
 * 1. `duplicate-name`: two files export a type with the same name.
 * 2. `duplicate-shape`: two exported data types with at least three fields accept each other's values,
 *    and at least one is not derived from a schema.
 * 3. `unused-export`: no other file, including tests, Svelte components and declaration files, uses an exported type.
 * 4. `renamed-type`: a type only gives an exported type another name.
 * 5. `unchecked-json`: server or shared code uses `JSON.parse` as anything but `unknown`.
 *
 * Exceptions remove the violation with the same rule, subject and files. One that matches nothing is itself a violation.
 *
 * Limits:
 * - Types defined in `.d.ts` files are outside every rule.
 * - A type imported from a `.svelte` file is `any` here, and types exported by a Svelte module script are outside every rule.
 * - Files outside `src`, and names in JSDoc comments, do not count as use.
 * - Tests and Svelte files are parsed but not type-checked. There, an import counts as use if anything outside the
 *   imports and exports refers to its local name, also if that is a parameter or variable with the same name, or an
 *   import in the other script of a Svelte file. A destructured `await import('./a.js')` counts even if its names are not used.
 * - In those files, a type is reported as unused if the only way to it is a module that is not imported by name or stored
 *   from `await import('./a.js')` directly (for example the parameter of `then` or `{#await}`, or `vi.importActual`),
 *   a member in brackets (`a['Thing']`), or an import whose path does not start with a dot.
 * - In Svelte markup, any word that matches the local name counts, also in plain text and comments inside `{ }`.
 *   A string there that contains `<!--` or `<script>` can hide a script, so a used type is reported as unused.
 * - `unchecked-json` does not see a cast in a later statement, or `parse` taken from a copy such as `{ ...JSON }`.
 * - Two reads in one function have the same subject and file, so replacing an accepted read with a new one is not noticed.
 */
export function scanTypeViolations(options: {
  rootDir: string;
  exceptions?: readonly TypeRuleException[];
}): TypeViolation[] {
  const project = loadProject(resolve(options.rootDir));
  const { violations: renames, renamed } = findRenames(project);
  const found = numberSubjects([
    ...findDuplicateNames(project),
    ...findDuplicateShapes(project, renamed),
    ...findUnusedExports(project),
    ...renames,
    ...findUncheckedJson(project),
  ]);

  const exceptions = new Map((options.exceptions ?? []).map((exception) => [keyOf(exception), exception]));
  const remaining = found.flatMap((violation) => {
    const exception = exceptions.get(keyOf(violation));
    if (exception === undefined) return [violation];
    exceptions.delete(keyOf(violation));
    const problem = exceptionProblem(exception, violation);
    return problem === undefined ? [] : [{ ...violation, message: `${violation.message} ${problem}` }];
  });
  const stale = [...exceptions.values()].map(({ rule, subject }): TypeViolation => ({
    rule,
    subject,
    locations: [EXCEPTIONS_FILE],
    message: `The ${rule} exception for \`${subject}\` matches nothing. Delete it from ${EXCEPTIONS_FILE}.`,
  }));
  return sortViolations([...remaining, ...stale]);
}
