import { describe, expect, it } from 'vitest';
import { informationMapNodes, informationRecordIds } from './information-content.js';
import { defaultRecordForSection, runtimeForRecord, selectionForRecord } from './information-model.js';

describe('Information page selection model', () => {
  it('maps every switchyard node to a reachable record in the matching section', () => {
    for (const node of informationMapNodes) {
      const selection = selectionForRecord(node.recordId);
      expect(informationRecordIds).toContain(node.recordId);
      expect(selection.record).toBe(node.recordId);
      expect(selection.section).toBe(node.section);
    }
  });

  it('maps route-specific stages to their runtime without generic phase records', () => {
    expect(runtimeForRecord('github-plan')).toBe('github');
    expect(runtimeForRecord('factory-direct')).toBe('factory');
    expect(runtimeForRecord('byoc-review')).toBe('byoc');
    expect(runtimeForRecord('factory-managed')).toBe('factory');
    expect(runtimeForRecord('runtime-contract')).toBeNull();

    const routeStages = [
      'github-plan', 'github-implement', 'github-review',
      'factory-direct', 'factory-implement', 'factory-review',
      'byoc-plan', 'byoc-implement', 'byoc-review',
    ];
    expect(routeStages.every((record) => informationRecordIds.includes(record as never))).toBe(true);
    expect(informationRecordIds).not.toContain('plan');
    expect(informationRecordIds).not.toContain('implement');
    expect(informationRecordIds).not.toContain('review');
  });

  it('opens one stable default record for each accordion section', () => {
    expect(defaultRecordForSection('factory')).toBe('factory');
    expect(defaultRecordForSection('runtimes')).toBe('runtime-contract');
    expect(defaultRecordForSection('path')).toBe('production-path');

    expect(selectionForRecord('byoc-review')).toEqual(selectionForRecord('byoc-review'));
  });
});
