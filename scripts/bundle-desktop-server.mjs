#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';
import { pruneInference } from './prune-inference.mjs';
import { stageModel } from './stage-model.mjs';

// Native packages have files of their own. Telemetry loads its packages by name, where a bundler can't see it.
const OUTSIDE = /^(better-sqlite3|koffi|sharp|@huggingface\/transformers|@vscode\/tree-sitter-wasm|@github\/copilot-sdk|@fastify\/otel|@opentelemetry\/[^/]+)(?:\/|$)/;
// Leaves out scripts, such as cytoscape's license-update.mjs.
const LICENSE_FILE = /^(?:licen[cs]e|copying|notice)(?!.*\.(?:[cm]?[jt]s|json)$)/i;
export const RULE = '='.repeat(80);

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));

/** Bundles the desktop server, copies the folders with its SQL beside it, and returns the packages it still loads. */
export async function bundleDesktopServer({ input, workers = [], outDir, sql }) {
  await using build = await rolldown({
    input: [input, ...workers],
    platform: 'node',
    tsconfig: false, // Inputs are emitted JS; the portal's generated $app config may not exist yet.
    external: OUTSIDE,
    plugins: [{
      name: 'one-main-module',
      transform: {
        filter: { code: 'import.meta.main' },
        // All of the bundle is the main module, so main.js would start a second server.
        handler(code, id) {
          return this.getModuleInfo(id).isEntry ? null : code.replaceAll('import.meta.main', 'false');
        },
      },
    }],
    onLog(level, log, report) {
      // The bundler only warns about a missing package, but the app couldn't start without it.
      report(log.code === 'UNRESOLVED_IMPORT' ? 'error' : level, log);
    },
  });
  const { output } = await build.write({ dir: outDir, format: 'esm', minify: false });
  for (const folder of sql) cpSync(folder, join(outDir, basename(folder)), { recursive: true });

  const { dependencies } = readJson(findPackageJSON(pathToFileURL(input)));
  const imports = output.flatMap((chunk) => [...chunk.imports, ...chunk.dynamicImports]);
  const names = [...Object.keys({ ...dependencies }), ...imports].flatMap((id) => OUTSIDE.exec(id)?.[1] ?? []);
  return [...new Set(names)].sort();
}

/** Returns the folders of `names` and of everything they need, each where Node would find it. */
function neededFolders(nodeModules, names) {
  const root = dirname(nodeModules);
  const needed = new Set();
  const find = (name, from) => {
    const folder = join(from, 'node_modules', name);
    if (existsSync(folder)) return folder;
    return from === root ? undefined : find(name, dirname(from));
  };
  const add = (folder) => {
    if (!folder || needed.has(folder)) return;
    needed.add(folder);
    const { dependencies, optionalDependencies, peerDependencies } = readJson(join(folder, 'package.json'));
    for (const name of Object.keys({ ...dependencies, ...optionalDependencies, ...peerDependencies })) {
      add(find(name, folder));
    }
  };
  for (const name of names) {
    const folder = find(name, root);
    if (!folder) throw new Error(`${name} isn't installed in ${nodeModules}`);
    add(folder);
  }
  return needed;
}

/** Returns the folder of every installed package. Those inside another package come after it. */
function installedFolders(nodeModules) {
  if (!existsSync(nodeModules)) return [];
  return readdirSync(nodeModules)
    .filter((entry) => !entry.startsWith('.'))
    .map((entry) => join(nodeModules, entry))
    .flatMap((path) => basename(path).startsWith('@') ? readdirSync(path).map((name) => join(path, name)) : [path])
    .flatMap((folder) => [folder, ...installedFolders(join(folder, 'node_modules'))]);
}

function unneededFolders(nodeModules, names) {
  const needed = neededFolders(nodeModules, names);
  return installedFolders(nodeModules).filter((folder) => !needed.has(folder));
}

/** Deletes every installed package that `names` don't need. */
export function keepOnlyPackages(nodeModules, names) {
  // From the inside out, so that each folder is still there.
  for (const folder of unneededFolders(nodeModules, names).reverse()) {
    rmSync(folder, { recursive: true, maxRetries: 5 });
    const scope = dirname(folder);
    if (basename(scope).startsWith('@') && readdirSync(scope).length === 0) rmdirSync(scope);
  }
}

const readText = (path) => readFileSync(path, 'utf8').replaceAll('\r\n', '\n').trim();

/** Returns the text in `scripts/licenses` with this name, if there is one. */
export function standardText(name) {
  const path = join(import.meta.dirname, 'licenses', `${name}.txt`);
  return existsSync(path) ? readText(path) : undefined;
}

/** Returns the texts of a package's license files. Without any, its manifest has to name a license that we have the text of. */
export function licenseTexts(folder, {
  name, version, licenses, license = licenses?.length === 1 ? licenses[0]?.type : undefined,
  author, authors = [author?.name ?? author ?? ''],
}) {
  const texts = readdirSync(folder, { withFileTypes: true })
    .filter((entry) => entry.isFile() && LICENSE_FILE.test(entry.name))
    .map((entry) => readText(join(folder, entry.name)));
  if (texts.length > 0) return texts;
  const text = String(license).split(/ OR |\//).map((choice) => standardText(choice.replace(/[()]/g, ''))).find(Boolean);
  if (!text) throw new Error(`${name} ${version} comes without the text of its license, ${license}. Add it to scripts/licenses`);
  // Without their addresses.
  const holders = authors.map((it) => it.replace(/\s*[<(].*/, '')).filter(Boolean).join(', ') || `the authors of ${name}`;
  return [text.replace(/<year> <(?:copyright holders|owner)>/, holders)];
}

/** Returns the name, version and license text of every installed package that `names` don't need. */
export function thirdPartyLicenses(nodeModules, names) {
  return unneededFolders(nodeModules, names)
    .map((folder) => {
      const manifest = readJson(join(folder, 'package.json'));
      const texts = licenseTexts(folder, manifest);
      return [RULE, `${manifest.name} ${manifest.version}`, RULE, '', texts.join('\n\n'), ''].join('\n');
    })
    .sort()
    .join('\n');
}

if (import.meta.main) {
  const stage = resolve(process.argv[2]);
  const server = resolve(import.meta.dirname, '../dist/server');
  const nodeModules = join(stage, 'node_modules');
  const outside = await bundleDesktopServer({
    input: join(server, 'core/composition/desktop-sidecar.js'),
    workers: ['inference-worker.js', 'embeddings.js']
      .map(name => join(server, 'slices/repository-information', name)),
    outDir: join(stage, 'dist/server/core/composition'),
    sql: ['schema', 'migrations'].map((folder) => join(server, 'core/persistence', folder)),
  });
  await stageModel(join(server, 'models/granite'), join(stage, 'dist/server/models/granite'));
  // The isolated runtime lives beside dist/server, never in the production npm install.
  const parser = '@vscode/tree-sitter-wasm';
  if (!outside.includes(parser)) throw new Error('Missing external Tree-sitter runtime');
  cpSync(join(server, '../node_modules', parser), join(stage, 'dist/node_modules', parser), { recursive: true });
  const names = outside.filter(name => name !== parser);
  // The code of what goes may be in the server's bundle or the portal's, so its license stays.
  mkdirSync(join(stage, 'licenses'), { recursive: true });
  writeFileSync(join(stage, 'licenses/THIRD-PARTY.txt'), thirdPartyLicenses(nodeModules, names));
  keepOnlyPackages(nodeModules, names);
  await pruneInference(nodeModules);
}
