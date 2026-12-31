import Value from 'typebox/value';
import { describe, expect, it } from 'vitest';
import {
  ActiveFlow,
  FlowPath,
  FlowStart,
  FlowStatus,
  InstanceSettings,
  SetupPair,
  SetupStatus,
  UpdateInstanceSettings,
} from './schemas.js';

describe('settings slice TypeBox schemas', () => {
  it('validates setup, device-flow, InstanceSettings, and UpdateInstanceSettings contracts', () => {
    expect(
      Value.Check(SetupStatus, {
        state: 'claimed',
        pairingAvailable: false,
        paired: true,
        signInAvailable: true,
      }),
    ).toBe(true);
    expect(Value.Check(SetupPair, { code: 'AbCdEfGhIjKlMnOpQrStUv' })).toBe(true);
    expect(Value.Check(FlowPath, { id: '11111111-1111-4111-8111-111111111111' })).toBe(true);
    const startedFlow = {
      flowId: '11111111-1111-4111-8111-111111111111',
      target: { purpose: 'portal' },
      expiresAt: 1_700_000_000_000,
      browserInstructions: {
        url: 'https://github.com/login/device',
        userCode: 'ABCD-1234',
      },
    };
    expect(Value.Check(FlowStart, startedFlow)).toBe(true);
    expect(Value.Check(ActiveFlow, { flow: startedFlow })).toBe(true);
    const reuse = { purpose: 'repository', repository: 'org/repo', existing: { id: 'existing', generation: 1 } };
    expect(Value.Check(FlowStart, { ...startedFlow, target: reuse })).toBe(true);
    expect(Value.Check(ActiveFlow, { flow: { ...startedFlow, target: reuse, browserInstructions: null } })).toBe(true);
    expect(Value.Check(FlowStart, { ...startedFlow, browserInstructions: null })).toBe(false);
    expect(Value.Check(FlowStart, { ...startedFlow, target: { ...reuse, reconnect: reuse.existing } })).toBe(false);
    expect(Value.Check(ActiveFlow, { flow: { ...startedFlow, target: { purpose: 'repository' } } })).toBe(false);
    expect(Value.Check(ActiveFlow, { flow: null })).toBe(true);
    expect(Value.Check(FlowStatus, { state: 'pending' })).toBe(true);

    const settings = {
      version: 1,
      repositoryEnabled: true,
      githubClientId: 'factory-client',
      teamRuns: 'all',
      visualEvidenceEnabled: false,
      instanceId: '11111111-1111-4111-8111-111111111111',
      deviceLabel: 'Alex-Desktop',
    };
    expect(Value.Check(InstanceSettings, settings)).toBe(true);
    expect(Value.Check(InstanceSettings, { ...settings, copilotEnabled: true })).toBe(true);
    for (const invalid of [
      { ...settings, instanceId: undefined },
      { ...settings, instanceId: '' },
      { ...settings, instanceId: 'x'.repeat(129) },
      { ...settings, deviceLabel: undefined },
      { ...settings, deviceLabel: '' },
      { ...settings, deviceLabel: 'x'.repeat(65) },
      { ...settings, extra: true },
    ]) {
      expect(Value.Check(InstanceSettings, invalid), JSON.stringify(invalid)).toBe(false);
    }

    expect(Value.Check(UpdateInstanceSettings, { version: 1, repositoryEnabled: true })).toBe(true);
    expect(
      Value.Check(UpdateInstanceSettings, {
        version: 1,
        repositoryEnabled: true,
        deviceLabel: 'Work-Laptop',
        factoryManagedMaxConcurrent: 4,
      }),
    ).toBe(true);
    for (const invalid of [
      { version: 1, repositoryEnabled: true, deviceLabel: '' },
      { version: 1, repositoryEnabled: true, deviceLabel: 'x'.repeat(65) },
      { version: 1, repositoryEnabled: true, factoryManagedMaxConcurrent: 0 },
      { version: 1, repositoryEnabled: true, factoryManagedMaxConcurrent: 9 },
      { version: 1, repositoryEnabled: true, instanceId: 'cannot-set' },
    ]) {
      expect(Value.Check(UpdateInstanceSettings, invalid), JSON.stringify(invalid)).toBe(false);
    }
  });
});
