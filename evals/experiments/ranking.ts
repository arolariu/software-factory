import { rankingFamilies } from '../datasets/ranking-v1.js';
import { fingerprint } from './embedding.js';

export const rankingDataset = 'aa1e5768c036f0eed344ed4525288b3c77afb501762bb9f50a758a4f6b349335';
export const revisions = {
  212: '3350e47ed31a0d09082dbcf3c73e253f2aad99c8',
  213: 'a28a7d436e422b229569e3ce31c17bd1872df6fb',
} as const;
export type Repository = ReturnType<typeof rankingFamilies>[number];

export function verifyRanking(data: Repository[]) {
  if (fingerprint(data) !== rankingDataset) throw new Error('Changed ranking dataset fingerprint');
  for (const repo of data) {
    for (const span of repo.spans) {
      const bytes = Buffer.from(repo.files[span.path]!);
      const original = bytes.toString('utf8', span.start, span.end);
      if (span.end > bytes.length || !original ||
        (span.kind === 'section' ? original !== span.text : !span.text.startsWith(`${original}(`))) {
        throw new Error('Incorrect byte label');
      }
    }
    for (const probe of repo.cases) {
      if (probe.answer && !repo.spans.some(span => fingerprint(span) === fingerprint(probe.answer))) {
        throw new Error('Missing answer label');
      }
    }
  }
  return data;
}

export function freezeRanking() {
  return verifyRanking(rankingFamilies());
}
