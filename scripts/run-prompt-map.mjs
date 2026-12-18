import { CANONICAL_BUILT_IN_AGENT_PACKAGES } from '../src/server/slices/agents/constants.ts';
import { LOCAL_PASS_KINDS } from '../src/shared/slices/runs/constants.ts';

const roles = {
  planner: {
    description: 'Prepares or revises a plan and decision record for owner approval.',
    trigger: 'Use when a planning turn requests an initial plan, a revision, a correction or a replacement.',
    script: 'validate-plan.mjs',
    policy: ['shared/plan'],
    tools: 'delivery/local-plan',
  },
  implementer: {
    description: 'Implements an approved piece, fixes findings and stages requested visual evidence.',
    trigger: 'Use when the assigned piece needs implementation, review fixes or repairs for failing checks.',
    script: 'check-scope.mjs',
    policy: [],
    tools: 'delivery/local-edits',
  },
  reviewer: {
    description: 'Reviews one piece at its bound commit and records a verdict for each acceptance criterion.',
    trigger: 'Use when a piece needs an independent review or verification of previous findings at a new head.',
    script: 'validate-verdict.mjs',
    policy: ['shared/verdict'],
    tools: 'delivery/local-review',
  },
  merger: {
    description: 'Resolves a prepared merge in the workspace and verifies the result before publication.',
    trigger: 'Use when a conflict-resolution turn is assigned to a prepared merge with bound base and head commits.',
    script: 'check-merge-state.mjs',
    policy: [],
    tools: 'delivery/local-edits',
  },
};

const evidence = {
  trigger: 'Use when a frontend piece or evidence-repair turn requires real before and after screenshots.',
  script: 'stage-evidence.mjs',
};

export const nativeDocuments = [];
export const byocPath = 'src/server/slices/loadouts/byoc-skills.generated.ts';
export const byocDocuments = [];
for (const { packageName, agentName: role, phase, skillNames } of CANONICAL_BUILT_IN_AGENT_PACKAGES) {
  const base = `agents/${packageName}`;
  const { description, policy, tools } = roles[role];
  const localTools = ['delivery/local-question', tools];
  const rules = ['shared/trust', `${role}/rules`];
  nativeDocuments.push({
    path: `${base}/com.github.copilot/agents/${role}.agent.md`,
    metadata: { name: role, description, phase, skills: skillNames },
    ids: [`${role}/agent`, `${role}/role`, ...policy, ...localTools],
  }, {
    path: `${base}/com.github.copilot/rules/trust-boundaries.md`,
    ids: ['shared/workspace', 'delivery/local-workspace', ...rules],
  });
  for (const name of skillNames) {
    const visual = name === 'factory-visual-evidence';
    const { trigger, script } = visual ? evidence : roles[role];
    const dir = `${base}/skills/${name}`;
    nativeDocuments.push({
      path: `${dir}/SKILL.md`,
      metadata: { name, description: trigger },
      script: `${dir}/scripts/${script}`,
      ids: [`${role}/${visual ? 'evidence-skill' : 'skill'}`, ...policy, ...localTools, ...rules],
    });
    byocDocuments.push({
      path: byocPath,
      metadata: {
        name,
        description: visual ? 'Use when visual evidence is requested in a BYOC turn without capture support.' : trigger,
      },
      script: `${dir}/scripts/${script}`,
      ids: [`${role}/${visual ? 'byoc-evidence-skill' : 'byoc-skill'}`, ...policy, 'delivery/runner-files', 'shared/trust'],
    });
  }
}

export const questions = { ask_owner: 'delivery/owner-question', ask_user: 'delivery/native-question' };

export const passPath = 'src/server/slices/runs/instructions/pass-sections.generated.ts';

const conflicts = [
  'conflict_markers_present', 'conflict_base_not_contained', 'conflict_checks_failed',
  'conflict_resolution_failed', 'conflict_resolution_timeout', 'conflict_resolution_waiting',
];

export const shortGuidance = new Set([
  'shared/inputs', 'shared/owner', 'shared/retry', 'shared/previous-failure',
  ...conflicts.map((code) => `delivery/github/${code}`),
]);

const planner = {
  role: 'planner/role', rules: ['shared/plan'], verification: ['planner/verify'], output: 'planner/output',
};
const implementer = {
  role: 'implementer/role', rules: ['shared/progress'], verification: ['implementer/verify'], output: 'implementer/output',
};
const tasks = {
  planner_initial: { ...planner, objective: 'planner/initial' },
  planner_replan: { ...planner, objective: 'planner/replan' },
  planner_revise: { ...planner, objective: 'planner/revise' },
  planner_fix: { ...planner, objective: 'planner/fix' },
  implement_piece: { ...implementer, objective: 'implementer/implement' },
  fix_piece: { ...implementer, objective: 'implementer/fix' },
  review_piece: {
    role: 'reviewer/role', objective: 'reviewer/review', rules: ['shared/verdict'],
    verification: ['reviewer/verify'], output: 'reviewer/output', stop: ['reviewer/missing-evidence'],
  },
  resolve_conflicts: {
    role: 'merger/role', objective: 'merger/resolve', rules: [],
    verification: ['merger/verify'], output: 'merger/output',
  },
  fix_visual_evidence: {
    role: 'implementer/evidence-role', objective: 'implementer/evidence', rules: ['shared/capture'],
    verification: ['implementer/verify-evidence'], output: 'implementer/evidence-output',
  },
};

function bind(profile, kind) {
  const task = tasks[kind];
  if (!task) throw new Error(`Missing task: ${kind}`);
  const plan = kind.startsWith('planner_');
  const review = kind === 'review_piece';
  const merge = kind === 'resolve_conflicts';
  const evidence = kind === 'fix_visual_evidence';
  const pass = profile === 'github' && kind === 'planner_initial' ? 'planner_assignment' : kind;
  const fields = { ...task, rules: [...task.rules], stop: [...(task.stop ?? [])] };
  const optional = ['shared/inputs', 'shared/owner'];
  if (review) optional.push('reviewer/prior');
  if (kind === 'implement_piece' || kind === 'fix_piece') optional.push('shared/verification');
  if (merge || kind === 'implement_piece' || (profile === 'local' && (kind === 'planner_initial' || review || evidence))) {
    optional.push('shared/retry');
  }
  if (merge) {
    const channel = profile === 'github' ? 'github' : 'workspace';
    optional.push(...conflicts.map((code) => `delivery/${channel}/${code}`));
  }
  if (profile !== 'runner') {
    if (plan) optional.push('shared/visual-plan');
    if (review) optional.push('shared/visual-review', 'shared/unexpected-review');
    if (kind === 'implement_piece' || kind === 'fix_piece') {
      const prefix = profile === 'github' ? 'pr' : 'local';
      optional.push('shared/capture', `delivery/${prefix}-evidence`, `delivery/${prefix}-unexpected`);
    }
  }
  if (profile === 'github') {
    const delivery = {
      planner_initial: 'assignment', review_piece: 'pr-review', resolve_conflicts: 'pr-merge',
      fix_visual_evidence: 'pr-evidence',
    };
    fields.rules.push(`delivery/${delivery[kind] ?? 'pr-edit'}`);
    fields.stop.push('delivery/github-question');
    if (pass !== 'planner_assignment') optional.push('delivery/keep-draft');
  } else {
    if (merge) {
      fields.rules.push('merger/prepared');
      fields.stop.push('merger/missing-state');
      optional.push('shared/previous-failure');
    }
    if (profile === 'local') {
      fields.rules.push('delivery/local-workspace');
      if (evidence) fields.rules.push('delivery/local-evidence');
      if (plan || review) fields.stop.push(plan ? 'delivery/local-plan' : 'delivery/local-review');
      fields.stop.push('delivery/local-stop');
      optional.push('delivery/local-scripts', 'delivery/local-paths');
    } else {
      fields.rules.push('delivery/runner-workspace', 'delivery/runner-tools');
      if (plan || review) fields.rules.push('delivery/runner-inspect');
      fields.stop.push('delivery/runner-files');
      optional.push(...Object.values(questions));
    }
  }
  return { profile, pass, fields, optional };
}

export const passes = ['github', 'local', 'runner'].flatMap((profile) =>
  LOCAL_PASS_KINDS.filter((kind) => profile !== 'runner' || kind !== 'fix_visual_evidence')
    .map((kind) => bind(profile, kind)));
