import { createRequire } from 'node:module';
import ts from 'typescript';

// Svelte's own types need the browser's, which server code must not see.
const { parse } = createRequire(import.meta.url)('svelte/compiler') as {
  parse(source: string, options: { modern: true }): { module: unknown; instance: unknown; fragment: unknown };
};

interface SourceImport {
  readonly specifier: string;
  /** Whether nothing is loaded at run time. `import { type A }` still loads the file. */
  readonly typeOnly: boolean;
}

/** Reads every import, re-export, `import()` and `import('…')` type of a TypeScript or Svelte file. */
export function readImports(fileName: string, text: string): SourceImport[] {
  if (!fileName.endsWith('.svelte')) return readTypeScript(text);
  try {
    return readSvelte(text);
  } catch (error) {
    throw new Error(`${fileName} can't be parsed: ${(error as Error).message}`, { cause: error });
  }
}

function readTypeScript(text: string): SourceImport[] {
  const imports: SourceImport[] = [];
  const add = (specifier: ts.Node | undefined, typeOnly: boolean) => {
    if (specifier && ts.isStringLiteralLike(specifier)) imports.push({ specifier: specifier.text, typeOnly });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, node.importClause?.isTypeOnly ?? false);
    else if (ts.isExportDeclaration(node)) add(node.moduleSpecifier, node.isTypeOnly);
    else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) add(node.arguments[0], false);
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal, true);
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
  readonly source?: SvelteText | null;
  readonly argument?: SvelteText;
  readonly importKind?: string;
  readonly exportKind?: string;
}

/** `'text'` has a value, and a template has one part more than it fills in. */
interface SvelteText {
  readonly value?: unknown;
  readonly quasis?: readonly { readonly value: { readonly cooked: string } }[];
}

function readSvelte(text: string): SourceImport[] {
  const imports: SourceImport[] = [];
  const add = (text: SvelteText | null | undefined, typeOnly: boolean) => {
    const specifier = text?.quasis?.length === 1 ? text.quasis[0]!.value.cooked : text?.value;
    if (typeof specifier === 'string') imports.push({ specifier, typeOnly });
  };
  const visit = (node: unknown): void => {
    if (typeof node !== 'object' || node === null) return;
    const { type, source, argument, importKind, exportKind } = node as SvelteNode;
    if (type === 'TSImportType') add(argument, true);
    else if (type === 'ImportExpression') add(source, false);
    else if (type === 'ImportDeclaration') add(source, importKind === 'type');
    else if (type === 'ExportNamedDeclaration' || type === 'ExportAllDeclaration') add(source, exportKind === 'type');
    for (const child of Object.values(node)) visit(child);
  };
  const { module, instance, fragment } = parse(text, { modern: true });
  visit([module, instance, fragment]);
  return imports;
}
