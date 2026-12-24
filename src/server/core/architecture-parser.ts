import { createRequire } from 'node:module';
import ts from 'typescript';

// Svelte's own types need the browser's, which server code must not see.
const { parse } = createRequire(import.meta.url)('svelte/compiler') as {
  parse(source: string, options: { modern: true }): { module: unknown; instance: unknown; fragment: unknown };
};

interface SourceImport {
  readonly specifier: string;
  /** Whether it takes only types, so nothing is loaded at run time. */
  readonly typeOnly: boolean;
}

/** Reads every import, re-export, `import()` and `import('…')` type of a TypeScript or Svelte file. */
export function readImports(fileName: string, text: string): SourceImport[] {
  return fileName.endsWith('.svelte') ? readSvelte(text) : readTypeScript(text);
}

function readTypeScript(text: string): SourceImport[] {
  const imports: SourceImport[] = [];
  const add = (specifier: ts.Node | undefined, typeOnly: boolean) => {
    if (specifier && ts.isStringLiteralLike(specifier)) imports.push({ specifier: specifier.text, typeOnly });
  };
  const allTypes = (names: readonly { readonly isTypeOnly: boolean }[]) =>
    names.length > 0 && names.every(({ isTypeOnly }) => isTypeOnly);
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) {
      const { isTypeOnly = false, name, namedBindings } = node.importClause ?? {};
      const named = !name && namedBindings && ts.isNamedImports(namedBindings) ? namedBindings.elements : [];
      add(node.moduleSpecifier, isTypeOnly || allTypes(named));
    } else if (ts.isExportDeclaration(node)) {
      const named = node.exportClause && ts.isNamedExports(node.exportClause) ? node.exportClause.elements : [];
      add(node.moduleSpecifier, node.isTypeOnly || allTypes(named));
    } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      add(node.arguments[0], false);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      add(node.argument.literal, true);
    }
    ts.forEachChild(node, visit);
  };
  visit(parseTypeScript(text));
  return imports;
}

function parseTypeScript(text: string): ts.SourceFile {
  return ts.createSourceFile('source.ts', text, {
    languageVersion: ts.ScriptTarget.Latest,
    jsDocParsingMode: ts.JSDocParsingMode.ParseNone,
  });
}

/** Reads every string and template of a TypeScript file. What a template fills in becomes a `?`. */
export function readStrings(text: string): string[] {
  const strings: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isStringLiteralLike(node)) strings.push(node.text);
    if (ts.isTemplateExpression(node)) strings.push([node.head, ...node.templateSpans.map(({ literal }) => literal)].map((part) => part.text).join('?'));
    ts.forEachChild(node, visit);
  };
  visit(parseTypeScript(text));
  return strings;
}

/** The parts of Svelte's syntax tree that name another module, in both scripts and in the markup. */
interface SvelteNode {
  readonly type?: string;
  readonly source?: { readonly value?: unknown } | null;
  readonly argument?: { readonly value?: unknown };
  readonly importKind?: string;
  readonly exportKind?: string;
  readonly specifiers?: readonly SvelteNode[];
}

function readSvelte(text: string): SourceImport[] {
  const imports: SourceImport[] = [];
  const add = (specifier: unknown, typeOnly: boolean) => {
    if (typeof specifier === 'string') imports.push({ specifier, typeOnly });
  };
  const isType = ({ importKind, exportKind }: SvelteNode) => importKind === 'type' || exportKind === 'type';
  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    const { type, source, argument, specifiers = [] } = node as SvelteNode;
    if (type === 'TSImportType') add(argument?.value, true);
    else if (type === 'ImportExpression') add(source?.value, false);
    else if (type === 'ImportDeclaration' || type === 'ExportNamedDeclaration' || type === 'ExportAllDeclaration') {
      add(source?.value, isType(node) || (specifiers.length > 0 && specifiers.every(isType)));
    }
    for (const child of Object.values(node)) visit(child);
  };
  const { module, instance, fragment } = parse(text, { modern: true });
  visit([module, instance, fragment]);
  return imports;
}
