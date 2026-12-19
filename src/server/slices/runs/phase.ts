import type { RunStore } from './store/store.js';
import type { ActivityIngestPort } from './activity/types.js';
import type { EffectsRunner } from './effects-runner.js';
import type { PieceRecord, PullInfo, RunPorts, RunRecord } from './types.js';

export interface FiledPieceIssue {
  workItemKey: string;
  issueUrl: string;
  title: string;
  pieceId: string;
  createdAt: number;
}
export interface PhaseContext {
  run: RunRecord; ports: RunPorts; store: RunStore; effects: EffectsRunner; workMode: WorkModeStrategy;
  now: () => number; newId: () => string; signal: AbortSignal | undefined;
  activityIngest?: ActivityIngestPort;
  visualEvidenceEnabled?: boolean;
  ownerFixAvailable?: (run: RunRecord) => boolean;
  onPieceIssueFiled?: (issue: FiledPieceIssue) => void;
}
export type Phase = (ctx: PhaseContext) => Promise<void>;
export type ImplementerObservation =
  | { kind: 'waiting'; label: string } | { kind: 'working' } | { kind: 'turn_ended'; pull: PullInfo | null }
  | { kind: 'failed'; error: string | null } | { kind: 'agent_waiting'; url: string | null };
export interface WorkModeStrategy {
  conflictResolution?: boolean;
  start(ctx: PhaseContext, piece: PieceRecord): Promise<void>;
  observe(ctx: PhaseContext, piece: PieceRecord): Promise<ImplementerObservation>;
  followUp(ctx: PhaseContext, piece: PieceRecord, input: { text: string; subject: string }): Promise<'sent' | 'pending' | 'failed'>;
  retry(ctx: PhaseContext, piece: PieceRecord): Promise<void>;
}
