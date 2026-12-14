import { describe, expect, it } from 'vitest';
import { informationMapNodes, informationRecords, informationSections } from './information-content.js';

describe('Information page content', () => {
  it('labels every BYOC stage as proposed even when opened directly', () => {
    for (const node of informationMapNodes.filter((node) => node.runtime === 'byoc' && node.kind === 'stage')) {
      const record = informationRecords[node.recordId];
      expect(record.title).toContain('Proposed');
      expect(record.evidence[0]).toContain('not available');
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
