export const runtimeIds = ['github', 'factory', 'byoc'] as const;
export type InformationRuntimeId = (typeof runtimeIds)[number];

interface RuntimeInformation {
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
    repositorySupport: 'Open GitHub.com issues. The factory host needs Git 2.38 or newer.',
    recommendedUse: 'Trusted repositories only. Sessions have file and shell access.',
    sessionCreation: 'The factory starts a local Copilot SDK session for each turn.',
    computeLocation: 'The factory host, not a container sandbox.',
    communication: 'Copilot SDK for model calls; Git and GitHub APIs for publishing.',
    sessionModel: 'One active turn per run for planning, implementation, review or conflict resolution.',
    plan: 'The factory pushes the plan and opens a draft pull request for your approval.',
    review: 'Local review and fix turns for each piece, followed by conflict resolution if needed.',
    customizations: 'Bundled role packages, not the saved factory loadout.',
    pullRequestOutput: 'One draft pull request per run.',
  },
  byoc: {
    name: 'BYOC (Bring-Your-Own-Compute)',
    repositorySupport: 'Not available for issue runs or jobs.',
    recommendedUse: 'Pair a runner and check its status.',
    sessionCreation: 'Pairing does not start Copilot work.',
    computeLocation: 'A machine you control running the Rust runner.',
    communication: 'The runner connects to the factory gateway over iroh.',
    sessionModel: 'Session containers are planned. The factory does not send work to a runner.',
    plan: 'Not available.',
    review: 'Not available.',
    customizations: 'You can save and preview loadouts. Delivery is planned.',
    pullRequestOutput: 'None.',
  },
};
