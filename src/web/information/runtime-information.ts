export interface RuntimeInformation {
  name: string;
  repositorySupport: string;
  recommendedUse: string;
  sessionCreation: string;
  computeLocation: string;
  communication: string;
}

export const runtimeInformation: readonly RuntimeInformation[] = [
  {
    name: 'GitHub-managed',
    repositorySupport: 'Available only for GitHub repositories.',
    recommendedUse: 'No additional task-size limit is specified.',
    sessionCreation: 'Uses @copilot and the GitHub API to schedule Copilot agentic sessions.',
    computeLocation: 'GitHub-hosted compute.',
    communication: '@copilot and the GitHub API.',
  },
  {
    name: 'Factory-managed',
    repositorySupport: 'No repository-type restriction is specified.',
    recommendedUse: 'Recommended only for small tasks.',
    sessionCreation: 'Creates Copilot agentic sessions with the Copilot SDK on that host platform.',
    computeLocation: 'The Software Factory host platform.',
    communication: 'Software Factory communicates with the sessions using AHP.',
  },
  {
    name: 'BYOC (Bring-Your-Own-Compute)',
    repositorySupport: 'Works with any type of Git repository.',
    recommendedUse: 'Recommended as the enterprise runtime for any task complexity, subject to compute capacity.',
    sessionCreation: 'An installable Rust-based worker creates, hosts, maintains, and orchestrates Copilot sessions.',
    computeLocation: 'The owner-supplied compute platform running the Rust worker.',
    communication: 'Communication between Software Factory and the worker is bi-directional.',
  },
];
