export type InformationRuntimeId = 'github' | 'factory' | 'byoc';

export interface RuntimeInformation {
  id: InformationRuntimeId;
  name: string;
  repositorySupport: string;
  recommendedUse: string;
  sessionCreation: string;
  computeLocation: string;
  communication: string;
  sessionModel: string;
  plan: string;
  review: string;
  customizations: string;
  pullRequestOutput: string;
}

export const runtimeInformation: readonly RuntimeInformation[] = [
  {
    id: 'github',
    name: 'GitHub-managed',
    repositorySupport: 'Available only for GitHub repositories.',
    recommendedUse: 'No additional task-size limit is specified.',
    sessionCreation: 'Uses @copilot and the GitHub API to schedule Copilot agentic sessions.',
    computeLocation: 'GitHub-hosted compute.',
    communication: '@copilot and the GitHub API.',
    sessionModel: 'GitHub Copilot cloud agent on GitHub-hosted compute.',
    plan: 'One plan commit on a draft pull request; the owner approves that revision.',
    review: 'Mention review, native Copilot review fallback and bounded fix passes.',
    customizations: 'Repository instructions apply; factory skills and MCP tools are not available.',
    pullRequestOutput: 'One pull request per run.',
  },
  {
    id: 'factory',
    name: 'Factory-managed',
    repositorySupport: 'No repository-type restriction is specified.',
    recommendedUse: 'Recommended only for small tasks.',
    sessionCreation: 'Creates Copilot agentic sessions with the Copilot SDK on that host platform.',
    computeLocation: 'The Software Factory host platform.',
    communication: 'Software Factory communicates with the sessions using AHP.',
    sessionModel: 'Multi-phase local Copilot SDK sessions (planner, implementer, reviewer, resolver) on the Software Factory host.',
    plan: 'A local planner writes plan.md and adr.md on a draft pull request for owner approval.',
    review: 'A local reviewer checks each piece with bounded fix passes, plus conflict resolution before owner merge.',
    customizations: 'Repository instructions apply; factory skills and MCP tools are not available.',
    pullRequestOutput: 'One pull request per run.',
  },
  {
    id: 'byoc',
    name: 'BYOC (Bring-Your-Own-Compute)',
    repositorySupport: 'Works with any type of Git repository.',
    recommendedUse: 'Recommended as the enterprise runtime for any task complexity, subject to compute capacity.',
    sessionCreation: 'An installable Rust-based worker creates, hosts, maintains, and orchestrates Copilot sessions.',
    computeLocation: 'The owner-supplied compute platform running the Rust worker.',
    communication: 'Communication between Software Factory and the worker is bi-directional.',
    sessionModel: 'Planner, implementer and reviewer sessions in isolated containers on a paired runner.',
    plan: 'A planner revision proposes 1 to 6 pieces for owner approval.',
    review: 'A reviewer session checks each pull-request head, with bounded fix rounds.',
    customizations: 'Skills, plugins and MCP tools from a pinned loadout.',
    pullRequestOutput: 'One draft pull request per approved piece.',
  },
];
