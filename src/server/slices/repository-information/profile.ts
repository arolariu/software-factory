import type { InformationManifestDto } from '../../../shared/slices/repository-information/manifest.js';
import { sourceFormat } from './policy.js';
import type { AnalyzedFile } from './types.js';

type Profile = InformationManifestDto['indexMetadata']['profile'];

function style(name: string) {
  if (name.includes('_')) return 'snake';
  if (/^\p{Lu}/u.test(name)) return 'pascal';
  return /\p{Ll}\p{Lu}/u.test(name) ? 'camel' : 'other';
}

function script(char: string) {
  if (/\p{Script=Latin}/u.test(char)) return 'latin';
  if (/\p{Script=Han}/u.test(char)) return 'han';
  if (/[\p{Script=Katakana}\p{Script=Hiragana}]/u.test(char)) return 'kana';
  if (/\p{Script=Hangul}/u.test(char)) return 'hangul';
  if (/\p{Script=Thai}/u.test(char)) return 'thai';
  if (/\p{Script=Cyrillic}/u.test(char)) return 'cyrillic';
  if (/\p{Script=Arabic}/u.test(char)) return 'arabic';
  return 'other';
}

// Reduce compact approved postings, including reused ones. No second read or parse of the source.
export function profileFor(files: readonly AnalyzedFile[]): Profile {
  const profile: Profile = {
    formats: { markdown: 0, typescript: 0, tsx: 0, javascript: 0, csharp: 0, python: 0, go: 0, rust: 0, java: 0 },
    identifiers: { snake: 0, pascal: 0, camel: 0, other: 0 },
    scripts: { latin: 0, han: 0, kana: 0, hangul: 0, thai: 0, cyrillic: 0, arabic: 0, other: 0 },
    passages: 0, terms: 0, distinct: 0,
  };
  const vocabulary = new Set<string>();
  for (const { file, records } of files) {
    profile.formats[sourceFormat(file.path)!]++;
    profile.passages += records.length;
    for (const record of records) {
      if (record.kind === 'declaration') profile.identifiers[style(record.title.split('.').at(-1)!)]++;
      profile.terms += record.length;
      for (const [i, term] of record.terms.entries()) {
        vocabulary.add(term);
        for (const char of term) if (/\p{L}/u.test(char)) profile.scripts[script(char)] += record.frequencies[i]!;
      }
    }
  }
  profile.distinct = vocabulary.size;
  return profile;
}
