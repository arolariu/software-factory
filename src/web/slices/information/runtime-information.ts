import { INFORMATION_RUNTIME_IDS } from './constants.js';

/** Ordered list of live issue-run execution runtimes compared in Information. */
export const runtimeIds = INFORMATION_RUNTIME_IDS;

/** Identifier of a live issue-run execution runtime (`'github' | 'factory' | 'byoc'`). */
export type InformationRuntimeId = (typeof runtimeIds)[number];

/** Structured capability summary for a single runtime row in the comparison table. */
export interface RuntimeInformation {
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

/** Authoritative user-facing comparison facts for GitHub-managed, Factory-managed, and BYOC runtimes. */
export const runtimeInformation: Readonly<Record<InformationRuntimeId, RuntimeInformation>> = {
  github: {
    name: 'GitHub-managed',
    repositorySupport: 'Open GitHub.com issues where Copilot can be assigned.',
    recommendedUse: 'Work that should run on GitHub rather than on your host.',
    sessionCreation: 'The factory assigns Copilot to the issue.',
    computeLocation: 'GitHub-hosted compute.',
    communication: '@copilot and the GitHub API.',
    sessionModel: 'The cloud agent works on the same pull request across phases.',
    plan: 'Approve the plan commit or request changes.',
    review: 'Mention review, then native Copilot review on a clean verdict. Fix rounds are limited.',
    customizations: 'GitHub repository settings, not the saved factory loadout.',
    pullRequestOutput: 'One draft pull request per run.',
  },
  factory: {
    name: 'Factory-managed',
    repositorySupport: 'Open GitHub.com issues or Classic Git issues. The factory host needs Git 2.38 or newer.',
    recommendedUse: 'Trusted repositories only. Classic Git uses a separate clone, but sessions have file and shell access on the host.',
    sessionCreation: 'The factory starts a local Copilot SDK session for each turn.',
    computeLocation: 'The factory host, not a container sandbox.',
    communication: 'Authorize Copilot separately for model calls. GitHub.com uses Git and GitHub APIs. Classic Git writes to local branches.',
    sessionModel: 'One active turn per run for planning, implementation, review or conflict resolution.',
    plan: 'The factory commits the plan and opens a draft pull request for your approval.',
    review: 'Local review and fix turns for each piece, followed by conflict resolution if needed.',
    customizations: 'Bundled role packages, not the saved factory loadout.',
    pullRequestOutput: 'One draft pull request per run. Classic Git creates a local pull request for review with no hosted checks.',
  },
  byoc: {
    name: 'BYOC (Bring-Your-Own-Compute)',
    repositorySupport: 'Open GitHub.com issues (Team runs set to all, runner online).',
    recommendedUse: 'Isolated runs with pinned skills, plugins and HTTPS MCP.',
    sessionCreation: 'Leases Copilot SDK containers on a paired runner.',
    computeLocation: 'A paired machine running factory-runner.',
    communication: 'Encrypted iroh QUIC link (direct, hole-punched or relay); GitHub APIs.',
    sessionModel: 'One container per pass, with live Activity and owner questions.',
    plan: 'The runner pushes plan.md and adr.md. The factory checks the plan and opens the draft pull request.',
    review: 'Runner review and bounded fix passes, plus conflict resolution.',
    customizations: 'Pinned skills, plugins (/loadout) and remote HTTPS MCP via gateway. Local stdio MCP awaits OS-sandbox proof.',
    pullRequestOutput: 'One draft pull request per run.',
  },
};
