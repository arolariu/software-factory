import { describe, expect, it } from 'vitest';
import { runCapabilityOp } from './customization-audit.js';

describe('customization-audit', () => {
  it('wraps synchronous capability operations across all capability kinds and rethrows failures', () => {
    expect(runCapabilityOp('skill', 'create', () => 's1', 's1')).toBe('s1');
    expect(runCapabilityOp('agent', 'create', () => 'a1', 'a1')).toBe('a1');
    expect(runCapabilityOp('plugin', 'create', () => 'p1', 'p1')).toBe('p1');
    expect(runCapabilityOp('mcp', 'create', () => 'm1', 'm1')).toBe('m1');
    expect(runCapabilityOp('loadout', 'save', () => 'l1', 'l1')).toBe('l1');
    expect(runCapabilityOp('skill', 'list', () => 3)).toBe(3);

    expect(() =>
      runCapabilityOp('plugin', 'delete', () => {
        throw new Error('plugin in use');
      }, 'p1'),
    ).toThrow('plugin in use');
  });
});
