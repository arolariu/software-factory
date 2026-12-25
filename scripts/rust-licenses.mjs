#!/usr/bin/env node
// Writes the licenses of the Rust crates that are part of the desktop app. Usage: rust-licenses.mjs <target> <output>
import { execFileSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import process from 'node:process';
import { licenseTexts, RULE, standardText } from './bundle-desktop-server.mjs';

const APP = 'factory-desktop-app';
// Some licenses want to hear where the source is.
const SOURCE = 'The source of each package below is on https://crates.io, under its name and version.\n\n';

/** Returns the crates of others that `app` contains, from what `cargo metadata` says. Tools that only build or test it don't count. */
export function shippedCrates({ packages, resolve: { nodes } }, app) {
  const needs = new Map(nodes.map(({ id, deps }) => [
    id, deps.filter(({ dep_kinds: kinds }) => kinds.some(({ kind }) => kind === null)).map(({ pkg }) => pkg),
  ]));
  const shipped = new Set();
  const add = (id) => {
    if (shipped.has(id)) return;
    shipped.add(id);
    needs.get(id).forEach(add);
  };
  add(packages.find(({ name }) => name === app).id);
  return packages.filter(({ id, source }) => source && shipped.has(id));
}

/** Returns every license text once, below the names of the crates that have it. */
export function crateLicenses(crates) {
  const owners = new Map();
  for (const crate of crates) {
    // A text with the crate's own name is for what it brings along from others.
    for (const text of [...licenseTexts(dirname(crate.manifest_path), crate), standardText(crate.name) ?? []].flat()) {
      owners.set(text, [...owners.get(text) ?? [], `${crate.name} ${crate.version}`]);
    }
  }
  return Array.from(owners, ([text, names]) => [RULE, ...names.sort(), RULE, '', text, ''].join('\n')).sort().join('\n');
}

if (import.meta.main) {
  const [target, output] = process.argv.slice(2);
  const metadata = execFileSync(process.env.CARGO ?? 'cargo', [
    'metadata', '--locked', '--format-version=1', `--filter-platform=${target}`,
    '--manifest-path', resolve(import.meta.dirname, '../src-tauri/Cargo.toml'),
  ], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  writeFileSync(output, SOURCE + crateLicenses(shippedCrates(JSON.parse(metadata), APP)));
}
