import type { LocalPassKind, PullFile } from '../types.js';
import { documentPaths, reviewPath, visualEvidenceStagingDir } from './document-contracts.js';

export type PassKind = LocalPassKind | 'planner_assignment';
type EvidenceChannel = 'pull_request' | 'workspace';

type BindingFacts = {
  plan: { issueNumber: number };
  piece: { issueNumber: number; targetPaths?: readonly string[] | undefined };
  review: { issueNumber: number; pieceId: string; round: number };
  merge: { planDirectory: string; conflictedFiles?: readonly string[] };
  evidence: { planDirectory: string; evidenceChannel?: EvidenceChannel };
};

const initial = { kind: 'plan', role: 'planner', task: 'initial' } as const;

export const phaseRules = {
  planner_assignment: initial,
  planner_initial: initial,
  planner_revise: { kind: 'plan', role: 'planner', task: 'revise' },
  planner_fix: { kind: 'plan', role: 'planner', task: 'fix' },
  planner_replan: { kind: 'plan', role: 'planner', task: 'replan' },
  implement_piece: { kind: 'piece', role: 'implementer', task: 'implement' },
  review_piece: { kind: 'review', role: 'reviewer', task: 'review' },
  fix_piece: { kind: 'piece', role: 'implementer', task: 'fix' },
  resolve_conflicts: { kind: 'merge', role: 'merger', task: 'resolve' },
  fix_visual_evidence: { kind: 'evidence', role: 'implementer', task: 'evidence' },
} as const satisfies Record<PassKind, {
  kind: keyof BindingFacts;
  role: 'planner' | 'implementer' | 'reviewer' | 'merger';
  task: string;
}>;

export type PhaseBinding = {
  [P in PassKind]: { pass: P } & BindingFacts[(typeof phaseRules)[P]['kind']];
}[PassKind];

export type PhaseScope = { pass: PassKind; protectedRoot: string } & (
  | { kind: 'plan' | 'review'; allowedDocuments: readonly string[] }
  | { kind: 'piece'; targetPaths: readonly string[] }
  | { kind: 'merge'; conflictedFiles: ReadonlySet<string> }
  | { kind: 'evidence'; evidenceChannel: EvidenceChannel }
);

export type DiffResult = { kind: 'ok' | 'empty' | 'incomplete' } | { kind: 'outside'; paths: string[] };

export function bindScope(binding: PhaseBinding): PhaseScope {
  const { pass } = binding;
  if (pass === 'resolve_conflicts' || pass === 'fix_visual_evidence') {
    const protectedRoot = binding.planDirectory.replace(/\/+$/, '');
    return pass === 'resolve_conflicts'
      ? { pass, kind: phaseRules[pass].kind, protectedRoot, conflictedFiles: new Set(binding.conflictedFiles) }
      : { pass, kind: phaseRules[pass].kind, protectedRoot, evidenceChannel: binding.evidenceChannel ?? 'pull_request' };
  }

  const { directory: protectedRoot, plan, adr } = documentPaths(binding.issueNumber);
  if (pass === 'review_piece') {
    const path = reviewPath(binding.issueNumber, binding.pieceId, binding.round);
    return { pass, kind: phaseRules[pass].kind, protectedRoot, allowedDocuments: [path] };
  }
  if (pass === 'implement_piece' || pass === 'fix_piece') {
    return { pass, kind: phaseRules[pass].kind, protectedRoot, targetPaths: [...(binding.targetPaths ?? [])] };
  }
  return { pass, kind: phaseRules[pass].kind, protectedRoot, allowedDocuments: [plan, adr] };
}

export function isProtectedPath(root: string, path: string): boolean {
  return path === root || path.startsWith(`${root}/`);
}

function permits(scope: PhaseScope, path: string): boolean {
  if (scope.kind === 'plan' || scope.kind === 'review') return scope.allowedDocuments.includes(path);
  if (isProtectedPath(scope.protectedRoot, path)) return false;
  if (scope.kind === 'evidence') {
    return scope.evidenceChannel === 'workspace' && path.startsWith(`${visualEvidenceStagingDir}/`);
  }
  if (scope.kind === 'merge') return scope.conflictedFiles.has(path);
  // Piece targets guide the reviewer; a necessary caller or test can be unlisted.
  return scope.kind === 'piece';
}

/** Adapters exclude proven merge inheritance and separately check protected files, artifacts and revisions. */
export function checkPhaseDiff(scope: PhaseScope, diff: { complete: boolean; files: readonly PullFile[] }): DiffResult {
  if (!diff.complete) return { kind: 'incomplete' };
  if (!diff.files.length) return { kind: 'empty' };
  const outside = new Set<string>();
  for (const { path, previousPath } of diff.files) {
    if (!permits(scope, path)) outside.add(path);
    if (previousPath !== null && !permits(scope, previousPath)) outside.add(previousPath);
  }
  return outside.size ? { kind: 'outside', paths: [...outside] } : { kind: 'ok' };
}
