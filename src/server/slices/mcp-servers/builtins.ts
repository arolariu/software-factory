import { BUILT_IN_MCP_SERVER_NAME } from './constants.js';
import type { DeclaredTool, Role } from './format.js';

/**
 * Built-in `software-factory` MCP server definition whose role-scoped tools are served locally by
 * the BYOC runner shim and bound to each session's run and role.
 */
export const builtInServer: { name: string; declaredTools: DeclaredTool[] } = {
  name: BUILT_IN_MCP_SERVER_NAME,
  declaredTools: [
    {
      name: 'get_run_context',
      description:
        'Returns the parent issue and the approved plan summary. For implementers and reviewers, it also returns the ' +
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
      description:
        'Submits a verdict and findings for the head commit that was reviewed, validated against the review rules of ' +
        'team runs. Ends the turn.',
      roles: ['reviewer'],
    },
    {
      name: 'report_progress',
      description: 'Adds a short status line to the run view.',
      roles: ['implementer'],
    },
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

/** Built-in `software-factory` tool names that every role's default loadout must retain. */
export const requiredTools: Record<Role, readonly string[]> = {
  planner: ['get_run_context'],
  implementer: ['get_run_context'],
  reviewer: ['get_run_context'],
};
