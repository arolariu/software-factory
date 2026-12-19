import { describe, expect, it } from 'vitest';
import { informationMapNodes, informationRecords, informationSections } from './information-content.js';
import { runtimeIds, runtimeInformation } from './runtime-information.js';

describe('Information page content', () => {
  it('Classic Git is a repository choice not a fourth runtime', () => {
    expect(runtimeIds).toHaveLength(3);
    expect(runtimeIds.filter((id) => runtimeInformation[id].repositorySupport.includes('Classic Git'))).toEqual(['factory']);
    expect(informationRecords['runtime-contract'].summary).toMatch(/Classic Git.*Factory-managed only/i);
    expect(informationRecords.destination.summary).toMatch(/Classic Git.*local pull request.*no hosted checks/i);
  });

  it('describes live BYOC stages without claiming unsupported local stdio MCP or jobs', () => {
    for (const node of informationMapNodes.filter((node) => node.runtime === 'byoc' && node.kind === 'stage')) {
      const record = informationRecords[node.recordId];
      expect(record.title).not.toContain('Proposed');
      expect(record.evidence.join(' ')).not.toContain('is not available');
    }
    expect(informationRecords.byoc.evidence.join(' ')).toContain('Scheduled jobs remain GitHub-managed or Factory-managed only.');
    expect(informationRecords['byoc-implement'].evidence.join(' ')).toContain('SANDBOX_UNAVAILABLE');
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

    expect(informationRecords['factory-implement'].evidence.join(' ')).toContain('not an operating system sandbox');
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
