import type { DeclaredTool, Role } from './mcp-format.js';

export {
  builtInAgentPackages,
  builtInAgents,
  loadBuiltInAgentPackages,
  resolveBuiltInAgentsRoot,
  type BuiltInAgent,
  type BuiltInAgentPackage,
} from '../slices/agents/builtins.js';
export {
  builtInSkills,
  type BuiltInSkill,
} from '../slices/skills/builtins.js';

// The factory's own tools for agents. A runner serves them and binds each call to its session's run and role. Until their schemas
// ship, they're declared tools.
export const builtInServer: { name: string; declaredTools: DeclaredTool[] } = {
  name: 'software-factory',
  declaredTools: [
    {
      name: 'get_run_context',
      description: 'Returns the parent issue and the approved plan summary. For implementers and reviewers, it also returns the ' +
        "piece's scope and acceptance checks. Everything comes back as data marked off from instructions.",
      roles: ['planner', 'implementer', 'reviewer'],
    },
    {
      name: 'submit_plan',
      description: 'Submits a plan revision, validated against the plan rules of team runs. Ends the turn.',
      roles: ['planner'],
    },
    {
      name: 'submit_review',
      description: 'Submits a verdict and findings for the head commit that was reviewed, validated against the review rules of ' +
        'team runs. Ends the turn.',
      roles: ['reviewer'],
    },
    { name: 'report_progress', description: 'Adds a short status line to the run view.', roles: ['implementer'] },
    {
      name: 'ask_owner',
      description: 'Asks the owner a question. The session waits for the answer.',
      roles: ['planner', 'implementer', 'reviewer'],
    },
    {
      name: 'report_finding',
      description: "Notes a problem outside the piece's scope as a suggestion for the owner. Capped per run.",
      roles: ['planner', 'implementer', 'reviewer'],
    },
  ],
};

// The software-factory tools each role can't work without. Every loadout includes them.
export const requiredTools: Record<Role, readonly string[]> = {
  planner: ['get_run_context'],
  implementer: ['get_run_context'],
  reviewer: ['get_run_context'],
};
