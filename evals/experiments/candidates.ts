import { hash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { EvidenceCandidate } from '../../src/server/slices/repository-information/types.js';
import { rankingDataset } from './ranking.js';

interface Capture {
  dataset: string;
  model: string;
  frames: { positions: number[]; candidates: EvidenceCandidate[] }[];
}

export const candidatePin = 'c1b399a82d62456498d0748eb48bb29b8eb99eae3c97d452c7243a5b362f6138';
export function verifyCapture(bytes: Buffer): Capture {
  if (hash('sha256', bytes) !== candidatePin) throw new Error('Changed candidate fingerprint');
  const captured: Capture = JSON.parse(bytes.toString());
  if (captured.dataset !== rankingDataset) throw new Error('Incompatible candidate dataset');
  return captured;
}

export function candidates() {
  const captured = verifyCapture(readFileSync(new URL('../datasets/candidates-v1.json', import.meta.url)));
  const result = readFileSync(new URL('../results/ranking-v1/replay-v2.json', import.meta.url));
  if (hash('sha256', result) !== 'bd992cae3269a5b4ccf73e5175019feea85dfe9e1888dec91436dbd4069e3d06' ||
      JSON.parse(result.toString()).candidatePin !== candidatePin) throw new Error('Invalid historical replay');
  return captured;
}
