#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmdirSync, rmSync, writeFileSync } from 'node:fs';
import { findPackageJSON } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import process from 'node:process';
import { pathToFileURL } from 'node:url';
import { rolldown } from 'rolldown';

// Native packages have files of their own. Telemetry loads its packages by name, where a bundler can't see it.
const OUTSIDE = /^(better-sqlite3|koffi|sharp|@github\/copilot-sdk|@fastify\/otel|@opentelemetry\/[^/]+)(?:\/|$)/;
const PACKAGE_FOLDER = /\/node_modules\/((?:.+\/node_modules\/)?(?:@[^/]+\/)?[^/]+)\//;
const LICENSE_FILE = /^(?:licen[cs]e|copying|notice)/i;
const RULE = '='.repeat(80);

const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const packagesIn = (ids, pattern) => [...new Set(ids.flatMap((id) => pattern.exec(id)?.[1] ?? []))].sort();

/**
 * Bundles the desktop server and copies its migrations beside it. Returns the names of the packages it
 * still loads, and the folders below `node_modules` of the packages it now contains.
 */
export async function bundleDesktopServer({ input, outDir, migrations }) {
  await using build = await rolldown({
    input,
    platform: 'node',
    external: OUTSIDE,
    // By default glob is a single file with other packages in it, whose licenses would go unnoticed.
    resolve: { alias: { glob: 'glob/raw' } },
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
  cpSync(migrations, join(outDir, 'migrations'), { recursive: true });

  const { dependencies } = readJson(findPackageJSON(pathToFileURL(input)));
  const imports = output.flatMap((chunk) => [...chunk.imports, ...chunk.dynamicImports]);
  const modules = output.flatMap((chunk) => chunk.moduleIds.map((id) => id.replaceAll('\\', '/')));
  return {
    loaded: packagesIn([...Object.keys({ ...dependencies }), ...imports], OUTSIDE),
    bundled: packagesIn(modules, PACKAGE_FOLDER),
  };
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

/** Deletes every installed package that `names` don't need. */
export function keepOnlyPackages(nodeModules, names) {
  const needed = neededFolders(nodeModules, names);
  const clean = (folder) => {
    for (const entry of readdirSync(folder)) {
      const path = join(folder, entry);
      if (entry.startsWith('.')) continue;
      if (entry.startsWith('@')) {
        clean(path);
        if (readdirSync(path).length === 0) rmdirSync(path);
      } else if (!needed.has(path)) {
        rmSync(path, { recursive: true, maxRetries: 5 });
      } else if (existsSync(join(path, 'node_modules'))) {
        clean(join(path, 'node_modules'));
      }
    }
  };
  clean(nodeModules);
}

/** Returns the name, version and license text of each package in `folders` that isn't kept for `names`. */
export function thirdPartyLicenses(nodeModules, folders, names) {
  const kept = neededFolders(nodeModules, names);
  return folders
    .map((folder) => join(nodeModules, folder))
    .filter((folder) => !kept.has(folder))
    .map((folder) => {
      const { name, version, license } = readJson(join(folder, 'package.json'));
      const texts = readdirSync(folder, { withFileTypes: true })
        .filter((entry) => entry.isFile() && LICENSE_FILE.test(entry.name))
        .map((entry) => readFileSync(join(folder, entry.name), 'utf8').replaceAll('\r\n', '\n').trim());
      if (texts.length === 0) {
        if (!license) throw new Error(`${name} ${version} doesn't say what its license is`);
        texts.push(`License: ${license}`);
      }
      return [RULE, `${name} ${version}`, RULE, '', texts.join('\n\n'), ''].join('\n');
    })
    .sort()
    .join('\n');
}

if (import.meta.main) {
  const stage = resolve(process.argv[2]);
  const server = resolve(import.meta.dirname, '../dist/server');
  const nodeModules = join(stage, 'node_modules');
  const { loaded, bundled } = await bundleDesktopServer({
    input: join(server, 'slices/settings/desktop-sidecar.js'),
    outDir: join(stage, 'dist/server/slices/settings'),
    migrations: join(server, 'core/persistence/migrations'),
  });
  mkdirSync(join(stage, 'licenses'), { recursive: true });
  writeFileSync(join(stage, 'licenses/THIRD-PARTY.txt'), thirdPartyLicenses(nodeModules, bundled, loaded));
  keepOnlyPackages(nodeModules, loaded);
}
