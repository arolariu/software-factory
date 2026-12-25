import type SQLite from 'better-sqlite3';
import { skillContentHash } from './format.js';

export function seedHistoricalSkill(db: SQLite.Database, options: { text?: string; hash?: string } = {}) {
  const id = 'legacy-skill';
  const text = options.text ?? '---\nname: legacy-skill\ndescription: Example\nextra: &ignored text\n---\nBody';
  const bytes = Buffer.from(text);
  const hash = options.hash ?? skillContentHash([{ path: 'SKILL.md', encoding: 'text', bytes }]);
  db.prepare("INSERT INTO skills (id, name, origin, created_at) VALUES (?, ?, 'owner', 1)").run(id, id);
  db.prepare(`INSERT INTO skill_versions (skill_id, version, content_hash, description, hidden_characters, author, created_at)
    VALUES (?, 1, ?, 'Example', 0, 'owner', 1)`).run(id, hash);
  db.prepare("INSERT INTO skill_files VALUES (?, 1, 'SKILL.md', 'text', ?)").run(id, bytes);
  return { id, files: [{ path: 'SKILL.md', text }] };
}
