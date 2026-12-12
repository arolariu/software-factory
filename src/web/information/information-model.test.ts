import { describe, expect, it } from 'vitest';
import { informationMapNodes, informationRecordIds } from './information-content.js';
import {
  defaultRecordForSection,
  evidenceStepForRecord,
  recordForEvidenceStep,
  recordForRuntime,
  recordForStage,
  runtimeForRecord,
  selectionForRecord,
  switchyardNeighbor,
} from './information-model.js';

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

  it('resolves runtime, stage and evidence-chain navigation targets cleanly', () => {
    expect(recordForRuntime('github')).toBe('github-managed');
    expect(recordForRuntime('factory')).toBe('factory-managed');
    expect(recordForRuntime('byoc')).toBe('byoc');

    expect(recordForStage('scope', 'byoc')).toBe('scope');
    expect(recordForStage('deliver', 'byoc')).toBe('destination');
    expect(recordForStage('plan', 'factory')).toBe('factory-direct');
    expect(recordForStage('implement', 'github')).toBe('github-implement');
    expect(recordForStage('review', 'byoc')).toBe('byoc-review');
    expect(recordForStage('plan', null)).toBe('production-path');

    expect(evidenceStepForRecord('factory')).toBe('intent');
    expect(evidenceStepForRecord('scope')).toBe('intent');
    expect(evidenceStepForRecord('runtime-contract')).toBe('route');
    expect(evidenceStepForRecord('byoc')).toBe('route');
    expect(evidenceStepForRecord('factory-implement')).toBe('work');
    expect(evidenceStepForRecord('github-review')).toBe('review');
    expect(evidenceStepForRecord('destination')).toBe('proof');

    expect(recordForEvidenceStep('intent', 'byoc')).toBe('scope');
    expect(recordForEvidenceStep('route', null)).toBe('runtime-contract');
    expect(recordForEvidenceStep('route', 'byoc')).toBe('byoc');
    expect(recordForEvidenceStep('work', 'factory')).toBe('factory-implement');
    expect(recordForEvidenceStep('review', 'github')).toBe('github-review');
    expect(recordForEvidenceStep('review', null)).toBe('production-path');
    expect(recordForEvidenceStep('proof', null)).toBe('destination');
  });

  it('navigates horizontally and vertically across switchyard lanes', () => {
    expect(switchyardNeighbor('scope', 'ArrowLeft')).toBeNull();
    expect(switchyardNeighbor('scope', 'ArrowRight')).toBe('runtime-contract');
    expect(switchyardNeighbor('runtime-contract', 'ArrowRight')).toBe('factory-managed');
    expect(switchyardNeighbor('factory-managed', 'ArrowUp')).toBe('github-managed');
    expect(switchyardNeighbor('factory-managed', 'ArrowDown')).toBe('byoc');
    expect(switchyardNeighbor('github-managed', 'ArrowUp')).toBeNull();
    expect(switchyardNeighbor('byoc', 'ArrowDown')).toBeNull();
    expect(switchyardNeighbor('byoc-review', 'ArrowRight')).toBe('destination');
    expect(switchyardNeighbor('destination', 'ArrowRight')).toBeNull();
    expect(switchyardNeighbor('scope', 'ArrowUp')).toBeNull();
    expect(switchyardNeighbor('factory', 'ArrowRight')).toBeNull();
  });
});
