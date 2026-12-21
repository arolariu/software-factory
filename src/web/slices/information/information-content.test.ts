import { describe, expect, it } from 'vitest';
import { informationMapNodes, informationRecords, informationSections } from './information-content.js';
import { runtimeIds, runtimeInformation } from './runtime-information.js';

describe('Information page content', () => {
  it('Classic Git is a repository choice not a third runtime', () => {
    expect(runtimeIds).toHaveLength(2);
    expect(runtimeIds.filter((id) => runtimeInformation[id].repositorySupport.includes('Classic Git'))).toEqual(['factory']);
    expect(informationRecords['runtime-contract'].summary).toMatch(/Classic Git.*Factory-managed only/i);
    expect(informationRecords.destination.summary).toMatch(/Classic Git.*local pull request.*no hosted checks/i);
  });

  it('shows a plan, implementation and review station on each supported route', () => {
    const stages = informationMapNodes.filter((node) => node.kind === 'stage');
    expect(stages).toHaveLength(6);
    for (const id of runtimeIds) {
      expect(stages.filter((node) => node.runtime === id).map((node) => informationRecords[node.recordId].stage))
        .toEqual(['plan', 'implement', 'review']);
    }
  });

  it('owns one complete field-report record for every selectable detail', () => {
    expect(informationSections.map((section) => section.id)).toEqual(['factory', 'runtimes', 'path']);
    expect(Object.keys(informationRecords)).toHaveLength(13);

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

  it('keeps the switchyard to eleven distinct readable controls', () => {
    expect(informationMapNodes).toHaveLength(11);
    expect(new Set(informationMapNodes.map((node) => node.id)).size).toBe(11);
    expect(informationMapNodes.map((node) => node.kind)).toEqual([
      'origin',
      'junction',
      'runtime', 'runtime',
      'stage', 'stage', 'stage',
      'stage', 'stage', 'stage',
      'destination',
    ]);
  });
});
