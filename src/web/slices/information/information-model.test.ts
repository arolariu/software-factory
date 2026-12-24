import { describe, expect, it } from 'vitest';
import { informationMapNodes, informationRecords } from './information-content.js';
import {
  defaultRecordForSection,
  evidenceStepForRecord,
  matchingExcerpt,
  recordForEvidenceStep,
  recordForRuntime,
  recordForStage,
  runtimeForRecord,
  selectionForRecord,
  switchyardNeighbor,
} from './information-model.js';

describe('Information page selection model', () => {
  it('clips the first literal body match and omits excerpts for heading hits', () => {
    const record = { ...informationRecords['factory-managed'], summary: `${'a'.repeat(90)}[Tool]${'b'.repeat(90)}`, evidence: ['[Tool]'] };
    expect(matchingExcerpt(record, ' [tool] ')).toBe(`…${'a'.repeat(60)}[Tool]${'b'.repeat(60)}…`);
    expect(matchingExcerpt(record, 'Factory-managed')).toBeNull();
    expect(matchingExcerpt(record, 'not here')).toBeNull();
  });
  it('maps every switchyard node to a reachable record in the matching section', () => {
    for (const node of informationMapNodes) {
      const selection = selectionForRecord(node.recordId);
      expect(informationRecords[node.recordId].id).toBe(node.recordId);
      expect(selection.record).toBe(node.recordId);
      expect(selection.section).toBe(node.section);
    }
  });

  it('maps route-specific stages to their runtime without generic phase records', () => {
    expect(runtimeForRecord('github-plan')).toBe('github');
    expect(runtimeForRecord('factory-direct')).toBe('factory');
    expect(runtimeForRecord('factory-review')).toBe('factory');
    expect(runtimeForRecord('factory-managed')).toBe('factory');
    expect(runtimeForRecord('runtime-contract')).toBeNull();

    for (const stage of ['plan', 'implement', 'review'] as const) {
      expect(informationRecords).not.toHaveProperty(stage);
      for (const runtime of ['github', 'factory'] as const) {
        expect(informationRecords[recordForStage(stage, runtime)]).toMatchObject({ stage, runtime });
      }
    }
  });

  it('opens one stable default record for each accordion section', () => {
    expect(defaultRecordForSection('factory')).toBe('factory');
    expect(defaultRecordForSection('runtimes')).toBe('runtime-contract');
    expect(defaultRecordForSection('path')).toBe('production-path');
  });

  it('resolves runtime, stage and evidence-chain navigation targets cleanly', () => {
    expect(recordForRuntime('github')).toBe('github-managed');
    expect(recordForRuntime('factory')).toBe('factory-managed');

    expect(recordForStage('scope', 'factory')).toBe('scope');
    expect(recordForStage('deliver', 'factory')).toBe('destination');
    expect(recordForStage('plan', 'factory')).toBe('factory-direct');
    expect(recordForStage('implement', 'github')).toBe('github-implement');
    expect(recordForStage('review', 'factory')).toBe('factory-review');
    expect(recordForStage('plan', null)).toBe('production-path');

    expect(evidenceStepForRecord('factory')).toBe('intent');
    expect(evidenceStepForRecord('scope')).toBe('intent');
    expect(evidenceStepForRecord('runtime-contract')).toBe('route');
    expect(evidenceStepForRecord('github-managed')).toBe('route');
    expect(evidenceStepForRecord('factory-implement')).toBe('work');
    expect(evidenceStepForRecord('github-review')).toBe('review');
    expect(evidenceStepForRecord('destination')).toBe('proof');

    expect(recordForEvidenceStep('intent', 'factory')).toBe('scope');
    expect(recordForEvidenceStep('route', null)).toBe('runtime-contract');
    expect(recordForEvidenceStep('route', 'factory')).toBe('factory-managed');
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
    expect(switchyardNeighbor('factory-managed', 'ArrowDown')).toBeNull();
    expect(switchyardNeighbor('github-managed', 'ArrowUp')).toBeNull();
    expect(switchyardNeighbor('factory-review', 'ArrowRight')).toBe('destination');
    expect(switchyardNeighbor('destination', 'ArrowRight')).toBeNull();
    expect(switchyardNeighbor('scope', 'ArrowUp')).toBeNull();
    expect(switchyardNeighbor('factory', 'ArrowRight')).toBeNull();
  });
});
