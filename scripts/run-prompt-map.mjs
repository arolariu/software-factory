import { CANONICAL_BUILT_IN_AGENT_PACKAGES } from '../src/server/slices/agents/constants.ts';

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
    ids: ['shared/workspace', ...rules],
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
