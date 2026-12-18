import { lstatSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { stringify } from 'yaml';
import { parseAgentMd } from '../src/shared/slices/agents/format.ts';
import { parseSkill } from '../src/server/slices/skills/format.ts';
import { renderSection } from './poml-render.mjs';
import { nativeDocuments } from './run-prompt-map.mjs';

const sourceDir = 'prompts/runs';
const sources = new Set(nativeDocuments.flatMap(({ ids }) => ids));
const scripts = nativeDocuments.flatMap(({ script }) => script ? [script] : []);

function checkTree(root, dir, allowed) {
  const files = new Set();
  function visit(path) {
    const stat = lstatSync(join(root, path));
    if (stat.isSymbolicLink()) throw new Error(`Unexpected link: ${path}`);
    if (stat.isDirectory()) {
      for (const name of readdirSync(join(root, path))) visit(`${path}/${name}`);
    } else {
      if (!stat.isFile() || stat.nlink !== 1 || !allowed.has(path)) throw new Error(`Unexpected file: ${path}`);
      files.add(path);
    }
  }
  visit(dir);
  return files;
}

function nativeMarkdown(root, doc, sections) {
  const body = doc.ids.map((id) => sections.get(id)).join('\n\n') + '\n';
  if (!doc.metadata) return body;
  const text = `---\n${stringify(doc.metadata, { lineWidth: 0 })}---\n\n${body}`;
  const parsed = doc.script
    ? parseSkill([
        { path: 'SKILL.md', text },
        { path: doc.script.slice(doc.script.lastIndexOf('scripts/')), text: readFileSync(join(root, doc.script), 'utf8') },
      ])
    : parseAgentMd(text);
  if (parsed.name !== doc.metadata.name || parsed.hiddenCharacters) throw new Error(`Invalid metadata: ${doc.path}`);
  return text;
}

export async function generateRunPrompts(root, mode) {
  if (mode !== 'write' && mode !== 'check') throw new Error('Expected --check or --write');
  const expected = new Set([...sources].map((id) => `${sourceDir}/${id}.poml`));
  const inputs = checkTree(root, 'prompts', expected);
  const native = checkTree(root, 'agents', new Set([...scripts, ...nativeDocuments.map((doc) => doc.path)]));
  for (const path of scripts) if (!native.has(path)) throw new Error(`Missing script: ${path}`);
  const sections = new Map();
  for (const id of [...sources].sort()) {
    const path = `${sourceDir}/${id}.poml`;
    if (!inputs.has(path)) throw new Error(`Missing source: ${id}`);
    sections.set(id, await renderSection(id, readFileSync(join(root, path), 'utf8')));
  }

  const outputs = new Map();
  for (const doc of nativeDocuments) {
    if (outputs.has(doc.path) || doc.ids.length !== new Set(doc.ids).size) throw new Error(`Duplicate binding: ${doc.path}`);
    outputs.set(doc.path, nativeMarkdown(root, doc, sections));
  }
  const changed = [...outputs.keys()].sort().filter((path) =>
    !native.has(path) || readFileSync(join(root, path), 'utf8') !== outputs.get(path));
  if (mode === 'write') {
    for (const path of changed) {
      mkdirSync(dirname(join(root, path)), { recursive: true });
      writeFileSync(join(root, path), outputs.get(path));
    }
  }
  return changed;
}

if (import.meta.main) {
  const mode = process.argv[2];
  try {
    if (process.argv.length !== 3 || !['--write', '--check'].includes(mode)) throw new Error('Expected --check or --write');
    const changed = await generateRunPrompts(resolve(import.meta.dirname, '..'), mode.slice(2));
    for (const path of changed) {
      const { ids } = nativeDocuments.find((doc) => doc.path === path);
      console.log(`${path}: ${ids.join(', ')}`);
    }
    console.log(`Run instructions: ${changed.length} ${mode === '--write' ? 'updated' : 'stale'}.`);
    if (mode === '--check' && changed.length) process.exitCode = 1;
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
