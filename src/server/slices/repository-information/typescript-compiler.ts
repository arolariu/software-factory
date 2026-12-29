import { posix } from 'node:path';
import ts from 'typescript';
import { bound } from '../../../shared/slices/repository-information/limits.js';
import { sha256Hex } from '../../core/security/digest.js';
import { byteOffsets } from './lexical.js';
import type { ApprovedUnit, VerifiedReference } from './types.js';

const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
  moduleDetection: ts.ModuleDetectionKind.Force, jsx: ts.JsxEmit.Preserve,
  strict: true, noLib: true, noEmit: true, noResolve: true, types: [], typeRoots: [], allowImportingTsExtensions: true,
};

type Units = Map<string, ApprovedUnit>;

function relativeModule(files: Units, from: string, name: string) {
  if (!/^\.\.?\//u.test(name) || /[\\%#?:\x00-\x1f]/u.test(name)) return;
  const path = posix.join(posix.dirname(from.slice(1)), name);
  const key = `/${path}`;
  if (files.has(key)) return key;
  // Never probe package metadata, index files, JavaScript substitutes or declaration libraries.
  if (!posix.extname(path) && files.has(`${key}.ts`) && !files.has(`${key}.tsx`)) return `${key}.ts`;
  return;
}

// Partition before binding. Scripts from different workspaces must not supply globals to each other.
function* components(files: Units) {
  const adjacent = new Map([...files.keys()].map(path => [path, new Set<string>()]));
  for (const [path, unit] of files) {
    for (const { fileName } of ts.preProcessFile(unit.text).importedFiles) {
      const other = relativeModule(files, path, fileName);
      if (!other) continue;
      adjacent.get(path)!.add(other);
      adjacent.get(other)!.add(path);
    }
  }
  for (const path of [...files.keys()].sort()) {
    if (!adjacent.has(path)) continue;
    const paths = new Set([path]);
    for (const member of paths) {
      for (const neighbor of adjacent.get(member)!) paths.add(neighbor);
      adjacent.delete(member);
    }
    yield new Map([...paths].sort().map(member => [member, files.get(member)!]));
  }
}

function programFor(files: Units, all: Units) {
  const host: ts.CompilerHost = {
    getSourceFile(name, language) {
      const unit = files.get(name);
      if (!unit) return;
      const source = ts.createSourceFile(name, unit.text, language, true);
      // Ambient modules and global augmentations can manufacture otherwise absent declarations.
      return source.statements.some(ts.isModuleDeclaration) ? undefined : source;
    },
    fileExists: name => files.has(name),
    readFile: name => files.get(name)?.text,
    getDefaultLibFileName: () => '',
    getCurrentDirectory: () => '/',
    getCanonicalFileName: name => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
    getDirectories: () => [],
    directoryExists: () => false,
    writeFile: () => { throw new Error('Emit is disabled'); },
    resolveTypeReferenceDirectiveReferences: references => references.map(() => ({ resolvedTypeReferenceDirective: undefined })),
    resolveModuleNameLiterals: (names, from) => names.map(name => {
      // Competing paths remain ambiguous even if only one is in this component.
      const resolvedFileName = relativeModule(all, from, name.text);
      return { resolvedModule: resolvedFileName && files.has(resolvedFileName) ? {
        resolvedFileName, extension: resolvedFileName.endsWith('.tsx') ? ts.Extension.Tsx : ts.Extension.Ts,
      } : undefined };
    }),
  };
  return ts.createProgram({ rootNames: [...files.keys()], options, host });
}

// Flow narrowing after a write or an assertion is not proof of the value passed at runtime.
function writtenDeclarations(checker: ts.TypeChecker, file: ts.SourceFile) {
  const writes = new Set<ts.Declaration>();
  function mark(node: ts.Node) {
    if (ts.isIdentifier(node)) {
      const symbol = ts.isShorthandPropertyAssignment(node.parent)
        ? checker.getShorthandAssignmentValueSymbol(node.parent) : checker.getSymbolAtLocation(node);
      if (symbol?.valueDeclaration) writes.add(symbol.valueDeclaration);
    } else ts.forEachChild(node, mark);
  }
  function scan(node: ts.Node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind >= ts.SyntaxKind.FirstAssignment &&
        node.operatorToken.kind <= ts.SyntaxKind.LastAssignment) mark(node.left);
    if (ts.isForOfStatement(node) || ts.isForInStatement(node)) mark(node.initializer);
    if ((ts.isPrefixUnaryExpression(node) || ts.isPostfixUnaryExpression(node)) &&
        (node.operator === ts.SyntaxKind.PlusPlusToken || node.operator === ts.SyntaxKind.MinusMinusToken)) mark(node.operand);
    ts.forEachChild(node, scan);
  }
  scan(file);
  return writes;
}

// With noLib, T[] becomes {} and even T[] & number can become number. Check the
// original annotations before relying on assignability or a narrowed argument.
function annotationGuard(checker: ts.TypeChecker) {
  const aliases = new Map<ts.Symbol, boolean>();
  function supported(node: ts.TypeNode): boolean {
    if (ts.isParenthesizedTypeNode(node)) return supported(node.type);
    if (ts.isUnionTypeNode(node)) return node.types.every(supported);
    if (!ts.isTypeReferenceNode(node)) return ts.isToken(node) || ts.isLiteralTypeNode(node);
    const reference = checker.getSymbolAtLocation(node.typeName);
    if (!reference || node.typeArguments) return false;
    const symbol = reference.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(reference) : reference;
    const cached = aliases.get(symbol);
    if (cached !== undefined) return cached;
    const alias = symbol.declarations?.[0];
    if (!alias || symbol.declarations?.length !== 1 || !ts.isTypeAliasDeclaration(alias) || alias.typeParameters) return false;
    aliases.set(symbol, false);
    const result = supported(alias.type);
    aliases.set(symbol, result);
    return result;
  }
  return supported;
}

function sourceInfo(program: ts.Program, file: ts.SourceFile, unit: ApprovedUnit) {
  const at = byteOffsets(unit.text);
  const targets = new Map<number, ApprovedUnit['targets'][number] | null>();
  for (const target of unit.targets) targets.set(target.start, targets.has(target.start) ? null : target);
  const errors = program.getSemanticDiagnostics(file);
  const invalid = (node: ts.Node, end = node.end) => errors.some(error =>
    error.start === undefined || (error.start >= node.getStart(file) && error.start < end));
  // The checker can return the first symbol after a duplicate import or an illegal reassignment.
  const unreliable = program.getSyntacticDiagnostics(file).length > 0 || /@ts-(?:ignore|nocheck|expect-error)/iu.test(unit.text) ||
    errors.some(error => error.code === 2630 || error.code === 2632) ||
    file.statements.some(node => (ts.isExportDeclaration(node) && invalid(node)) ||
      (ts.isImportDeclaration(node) && node.importClause && invalid(node.importClause)));
  function target(name: ts.Identifier) {
    const record = targets.get(at(name.getStart(file)));
    return record?.end === at(name.end) ? record.id : null;
  }
  const checker = program.getTypeChecker();
  return { at, invalid, unreliable, target, supported: annotationGuard(checker), writes: writtenDeclarations(checker, file) };
}

type Sources = Map<ts.SourceFile, ReturnType<typeof sourceInfo>>;

function staticName(checker: ts.TypeChecker, call: ts.CallExpression) {
  const { expression } = call;
  if (ts.isOptionalChain(call)) return;
  if (ts.isIdentifier(expression)) return expression;
  if (!ts.isPropertyAccessExpression(expression) || !ts.isIdentifier(expression.expression) ||
      !ts.isIdentifier(expression.name)) return;
  const receiver = checker.getSymbolAtLocation(expression.expression);
  const declaration = receiver?.declarations?.[0];
  return declaration && ts.isNamespaceImport(declaration) && !ts.isPartOfTypeOnlyImportOrExportDeclaration(declaration)
    ? expression.name : undefined;
}

function unalias(checker: ts.TypeChecker, name: ts.Identifier) {
  let symbol = checker.getSymbolAtLocation(name);
  const seen = new Set<ts.Symbol>();
  while (symbol && symbol.flags & ts.SymbolFlags.Alias) {
    if (seen.has(symbol) || symbol.declarations?.length !== 1) return;
    seen.add(symbol);
    const declaration = symbol.declarations[0]!;
    if (ts.isPartOfTypeOnlyImportOrExportDeclaration(declaration) ||
        !(ts.isImportSpecifier(declaration) || ts.isImportClause(declaration) || ts.isExportSpecifier(declaration))) return;
    symbol = checker.getImmediateAliasedSymbol(symbol);
  }
  return symbol;
}

function uncertain(type: ts.Type) {
  return !!(type.flags & (ts.TypeFlags.Any | ts.TypeFlags.Unknown | ts.TypeFlags.Never | ts.TypeFlags.TypeParameter));
}

function primitiveLiteral(node: ts.Expression) {
  return (ts.isLiteralExpression(node) && !ts.isRegularExpressionLiteral(node)) ||
    node.kind === ts.SyntaxKind.TrueKeyword || node.kind === ts.SyntaxKind.FalseKeyword || node.kind === ts.SyntaxKind.NullKeyword;
}

function staticIdentifier(checker: ts.TypeChecker, sources: Sources, argument: ts.Identifier) {
  // A var redeclaration (including destructuring) can keep the parameter as valueDeclaration.
  const symbol = checker.getSymbolAtLocation(argument);
  const declaration = symbol?.declarations?.length === 1 ? symbol.valueDeclaration : undefined;
  if (!declaration || !(ts.isParameter(declaration) || ts.isVariableDeclaration(declaration))) return false;
  const info = sources.get(declaration.getSourceFile());
  if (!info || info.invalid(declaration) || info.writes.has(declaration)) return false;
  if (declaration.type && !info.supported(declaration.type)) return false;
  if (ts.isParameter(declaration)) return !!declaration.type && !declaration.initializer &&
    !uncertain(checker.getTypeAtLocation(declaration));
  return !!(declaration.parent.flags & ts.NodeFlags.Const) &&
    !!declaration.initializer && primitiveLiteral(declaration.initializer);
}

function staticArgument(checker: ts.TypeChecker, sources: Sources, argument: ts.Expression): boolean {
  if (ts.isParenthesizedExpression(argument)) return staticArgument(checker, sources, argument.expression);
  if (primitiveLiteral(argument)) return true;
  if (ts.isPrefixUnaryExpression(argument)) return ts.isNumericLiteral(argument.operand);
  return ts.isIdentifier(argument) && staticIdentifier(checker, sources, argument);
}

function supportedSignature(sources: Sources, declaration: ts.FunctionDeclaration) {
  const { invalid, supported } = sources.get(declaration.getSourceFile())!;
  if (invalid(declaration, declaration.body?.pos) || declaration.typeParameters ||
      (declaration.type && !supported(declaration.type))) return false;
  return declaration.parameters.every(({ type, initializer }) =>
    type ? supported(type) : !!initializer && primitiveLiteral(initializer));
}

function uniqueOverload(checker: ts.TypeChecker, signatures: readonly ts.Signature[], args: ts.Type[]) {
  const matches = [];
  for (const signature of signatures) {
    const declaration = signature.declaration;
    if (!declaration || !ts.isFunctionDeclaration(declaration) ||
        declaration.parameters.some(parameter => parameter.dotDotDotToken || parameter.questionToken || parameter.initializer)) return;
    if (args.length !== signature.parameters.length) continue;
    const parameters = signature.parameters.map(parameter => checker.getTypeOfSymbolAtLocation(parameter, declaration));
    if (parameters.some(uncertain)) return;
    if (args.every((type, index) => checker.isTypeAssignableTo(type, parameters[index]!))) matches.push(declaration);
  }
  return matches.length === 1 ? matches[0] : undefined;
}

// A recovery signature (or TypeScript's first match among several viable overloads) is not a proof.
function uniqueSignature(checker: ts.TypeChecker, sources: Sources, call: ts.CallExpression, signatures: readonly ts.Signature[]) {
  const selected = checker.getResolvedSignature(call);
  if (!selected) return;
  const args = call.arguments.map(arg => checker.getTypeAtLocation(arg));
  if (args.some(uncertain) || !call.arguments.every(arg => staticArgument(checker, sources, arg))) return;
  if (signatures.length === 1) {
    if (selected.parameters.some(parameter => uncertain(checker.getTypeOfSymbolAtLocation(parameter, call)))) return;
  } else if (uniqueOverload(checker, signatures, args) !== selected.declaration) return;
  return selected.declaration;
}

function resolveCall(checker: ts.TypeChecker, sources: Sources, call: ts.CallExpression, name: ts.Identifier | undefined) {
  if (!name) return { state: 'unsupported', target: null } as const;
  const symbol = unalias(checker, name);
  const declarations = symbol?.declarations;
  if (!declarations?.length) return { state: 'missing', target: null } as const;
  const functions = declarations.filter(ts.isFunctionDeclaration);
  if (functions.length !== declarations.length || !functions.some(fn => fn.body)) return { state: 'unsupported', target: null } as const;
  const signatures = checker.getTypeAtLocation(call.expression).getCallSignatures();
  const supported = functions.every(fn => supportedSignature(sources, fn));
  const declaration = supported ? uniqueSignature(checker, sources, call, signatures) : undefined;
  if (functions.filter(fn => fn.body).length !== 1 || sources.get(call.getSourceFile())!.invalid(call) ||
      !declaration || !ts.isFunctionDeclaration(declaration) || !functions.includes(declaration)) {
    return { state: signatures.length > 1 ? 'ambiguous' : 'unsupported', target: null } as const;
  }
  const target = declaration.name && sources.get(declaration.getSourceFile())!.target(declaration.name);
  return target ? { state: 'resolved', target } as const : { state: 'unsupported', target: null } as const;
}

function bindComponent(units: Units, all: Units, references: VerifiedReference[]) {
  const program = programFor(units, all);
  const checker = program.getTypeChecker();
  const sources: Sources = new Map();
  for (const file of program.getSourceFiles()) sources.set(file, sourceInfo(program, file, units.get(file.fileName)!));
  const unreliable = [...sources.values()].some(source => source.unreliable);
  for (const [key, { path, text }] of units) {
    const source = sha256Hex(path);
    // Quarantined ambient contexts still contribute unsupported call sites, never symbols.
    const file = program.getSourceFile(key) ?? ts.createSourceFile(key, text, ts.ScriptTarget.ES2024, true);
    const info = sources.get(file);
    const at = info?.at ?? byteOffsets(text);
    let count = 0;
    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        bound('References', 'items', ++count, 4096);
        bound('References', 'items', references.length + 1, 262_144);
        const name = info && staticName(checker, node);
        const span = name ?? node.expression;
        const result = resolveCall(checker, sources, node, name);
        const binding = unreliable && result.target ? { state: 'ambiguous', target: null } as const : result;
        references.push({ source, start: at(span.getStart(file)), end: at(span.end), ...binding });
      }
      ts.forEachChild(node, visit);
    };
    visit(file);
  }
}

export function bindTypescript(inputs: readonly ApprovedUnit[]): VerifiedReference[] {
  const files: Units = new Map();
  for (const unit of inputs) {
    if (!/\.tsx?$/u.test(unit.path) || unit.path.endsWith('.d.ts')) continue;
    const path = `/${unit.path}`;
    if (files.has(path)) throw new Error('Duplicate compiler input');
    files.set(path, unit);
  }
  const references: VerifiedReference[] = [];
  for (const units of components(files)) bindComponent(units, files, references);
  return references.sort((a, b) => Number(a.source > b.source) - Number(a.source < b.source) || a.start - b.start || a.end - b.end);
}
