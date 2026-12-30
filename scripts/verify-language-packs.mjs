import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import './ts-loader.mjs';

const { captureRules, languagePacks } = await import('../src/server/slices/repository-information/catalog.ts');
const mode = process.argv[2] ?? '--offline';
assert(['--offline', '--remote', '--remote-rules'].includes(mode) && process.argv.length <= 3,
  'Usage: node scripts/verify-language-packs.mjs [--offline | --remote | --remote-rules]');

const root = resolve(import.meta.dirname, '..');
const ruleDirectory = join(root, 'catalog/languages');
const wasmDirectory = join(root, 'node_modules/@vscode/tree-sitter-wasm');
const wasm = JSON.parse(readFileSync(join(wasmDirectory, 'package.json'), 'utf8'));
const project = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
assert.equal(wasm.name, '@vscode/tree-sitter-wasm');
assert.equal(wasm.version, '0.3.1');
assert.equal(project.devDependencies[wasm.name], wasm.version);
assert.equal(project.dependencies[wasm.name], undefined);
assert.equal(wasm.license, 'MIT');
const license = readFileSync(join(wasmDirectory, 'LICENSE'));
assert.equal(hash('sha256', license), 'c2cfccb812fe482101a8f04597dfc5a9991a6b2748266c47ac91b6a5aae15383');
const cdn = `https://cdn.jsdelivr.net/npm/${wasm.name}@${wasm.version}`;
const assets = new Map();
const ruleFiles = new Set();

function check(file, bytes) {
  assert.equal(bytes.length, file.bytes, file.name);
  assert.equal(hash('sha256', bytes), file.sha256, file.name);
  const previous = assets.get(file.url);
  if (previous) assert.deepEqual(previous.file, file);
  else assets.set(file.url, { file, bytes });
}

for (const pack of languagePacks) {
  if (pack.adapter === 'markdown') continue;
  const [grammar, rules] = pack.files;
  assert.match(grammar.name, /^tree-sitter-[a-z][a-z0-9-]{0,63}\.wasm$/);
  assert.equal(grammar.source, wasm.name);
  assert.equal(grammar.revision, wasm.version);
  assert.equal(grammar.license, wasm.license);
  assert.equal(grammar.url, `${cdn}/wasm/${grammar.name}`);
  check(grammar, readFileSync(join(wasmDirectory, 'wasm', grammar.name)));
  assert.match(rules.name, /^[a-z][a-z0-9-]{0,63}\.json$/);
  assert.match(rules.revision, /^[a-f0-9]{40}$/);
  assert.equal(rules.source, 'arolariu/software-factory');
  assert.equal(project.repository, `github:${rules.source}`);
  assert.equal(rules.license, project.license ?? 'UNLICENSED');
  assert.equal(rules.url, `https://raw.githubusercontent.com/${rules.source}/${rules.revision}/catalog/languages/${rules.name}`);
  const data = readFileSync(join(ruleDirectory, rules.name));
  check(rules, data);
  assert.equal(Boolean(captureRules(data.toString('utf8')).imports), pack.imports);
  ruleFiles.add(rules.name);
}
assert.deepEqual(new Set(readdirSync(ruleDirectory)), ruleFiles);

let downloaded = 0;
async function compare(url, bytes) {
  const response = await fetch(url, {
    redirect: 'error', credentials: 'omit', signal: AbortSignal.timeout(60_000),
    headers: { 'accept-encoding': 'identity' },
  });
  assert.equal(response.status, 200, url);
  assert.equal(response.headers.get('content-encoding') ?? 'identity', 'identity');
  let offset = 0;
  for await (const chunk of response.body) {
    downloaded += chunk.byteLength;
    const next = offset + chunk.byteLength;
    assert(next <= bytes.length && bytes.subarray(offset, next).equals(chunk), `Unexpected bytes at ${offset}: ${url}`);
    offset = next;
  }
  assert.equal(offset, bytes.length, url);
}

const total = [...assets.values()].reduce((sum, { file }) => sum + file.bytes, 0);
assert(total + license.length <= 15_000_000, 'Language pack validation exceeds the transfer budget');
try {
  if (mode === '--remote') await compare(`${cdn}/LICENSE`, license);
  for (const [url, { file, bytes }] of assets) {
    if (mode === '--remote' || (mode === '--remote-rules' && ruleFiles.has(file.name))) await compare(url, bytes);
    console.log(file.name, file.bytes, file.sha256, file.license, url);
  }
  console.log(`Verified ${assets.size} distinct assets: ${total} bytes (${mode}).`);
} finally {
  console.log(`Downloaded ${downloaded} bytes.`);
}
