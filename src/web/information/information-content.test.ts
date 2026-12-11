import { describe, expect, it } from 'vitest';
import { informationMapNodes, informationRecords, informationSections } from './information-content.js';
import { runtimeInformation } from './runtime-information.js';

const legacyComparison = [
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
] as const;

describe('Information page content', () => {
  it('preserves the issue 44 runtime comparison while adding richer behavior fields', () => {
    expect(runtimeInformation).toHaveLength(3);
    expect(runtimeInformation.map((runtime) => ({
      name: runtime.name,
      repositorySupport: runtime.repositorySupport,
      recommendedUse: runtime.recommendedUse,
      sessionCreation: runtime.sessionCreation,
      computeLocation: runtime.computeLocation,
      communication: runtime.communication,
    }))).toEqual(legacyComparison);

    for (const runtime of runtimeInformation) {
      expect(runtime.sessionModel.length).toBeGreaterThan(0);
      expect(runtime.plan.length).toBeGreaterThan(0);
      expect(runtime.review.length).toBeGreaterThan(0);
      expect(runtime.customizations.length).toBeGreaterThan(0);
      expect(runtime.pullRequestOutput.length).toBeGreaterThan(0);
    }
  });

  it('owns one complete field-report record for every selectable detail', () => {
    expect(informationSections.map((section) => section.id)).toEqual(['factory', 'runtimes', 'path']);
    expect(Object.keys(informationRecords)).toHaveLength(17);

    for (const record of Object.values(informationRecords)) {
      expect(record.title.trim()).not.toBe('');
      expect(record.summary.trim()).not.toBe('');
      expect(record.fields.length).toBeGreaterThan(0);
      expect(record.evidence.length).toBeGreaterThan(0);
    }

    expect(informationRecords.destination.fields.find((field) => field.label === 'Merge')?.value)
      .toContain('in the portal or on GitHub');
    expect(informationRecords['factory-implement'].evidence.join(' ')).toContain('.github/workflows');

    // Factory-managed reflects multi-phase local Copilot SDK orchestration while keeping BYOC-only customizations clear.
    const factoryText = [
      informationRecords['factory-managed'].summary,
      ...informationRecords['factory-managed'].fields.map((f) => f.value),
      ...informationRecords['factory-managed'].evidence,
      informationRecords['factory-direct'].summary,
      informationRecords['factory-implement'].summary,
      ...informationRecords['factory-implement'].fields.map((f) => f.value),
      informationRecords['factory-review'].summary,
    ].join(' ');
    expect(factoryText).toContain('Copilot SDK');
    expect(factoryText).toContain('plan');
    expect(factoryText).toContain('conflict resolution');
    expect(factoryText).toContain('shell');
    expect(factoryText).toContain('@copilot');
    expect(factoryText).toContain('BYOC');
    expect(informationRecords['factory-direct'].stage).toBe('plan');
    expect(runtimeInformation.find((r) => r.id === 'factory')?.customizations)
      .toContain('factory skills and MCP tools are not available');
  });

  it('keeps the switchyard to fifteen distinct readable controls', () => {
    expect(informationMapNodes).toHaveLength(15);
    expect(new Set(informationMapNodes.map((node) => node.id)).size).toBe(15);
    expect(informationMapNodes.map((node) => node.kind)).toEqual([
      'origin',
      'junction',
      'runtime', 'runtime', 'runtime',
      'stage', 'stage', 'stage',
      'stage', 'stage', 'stage',
      'stage', 'stage', 'stage',
      'destination',
    ]);
  });
});
