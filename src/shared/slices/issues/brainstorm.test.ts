import Value from 'typebox/value';
import { expect, it } from 'vitest';
import { BrainstormCommand, BrainstormDetail, BrainstormNotice, StartBrainstorm } from './brainstorm.js';
import { brainstormTurns } from './draft.js';

it('accepts configured peers but no authority or empty work', () => {
  const input = {
    requestId: 'open', accountId: 'account', seed: { title: 'Export orders' },
    agents: 2, primary: { model: 'gpt-5', reasoningEffort: 'low' },
  };
  expect(Value.Check(StartBrainstorm, input)).toBe(true);
  for (const agents of [3, 4, 5, 10, 19, 20]) {
    expect(Value.Check(StartBrainstorm, { ...input, agents, secondary: { model: 'claude' } })).toBe(true);
  }
  for (const invalid of [
    { agents: 1 }, { agents: 2.5 }, { agents: 21 }, { seed: { prompt: '  ' } }, { seed: { labels: ['label'] } },
    { seed: { body: 'text', labels: Array(11).fill('one') } }, { seed: { title: 'T', mode: 'generate' } },
    { primary: { model: 'model', tools: [] } }, { repository: 'elsewhere' },
  ]) expect(Value.Check(StartBrainstorm, { ...input, ...invalid })).toBe(false);
});

it('binds approval to an existing version and limits owner guidance', () => {
  const command = { requestId: 'decide', expectedSequence: 2 };
  const approval = { ...command, action: 'approve', version: 1 };
  expect(Value.Check(BrainstormCommand, approval)).toBe(true);
  expect(Value.Check(BrainstormCommand, { ...approval, body: 'replacement' })).toBe(false);
  expect(Value.Check(BrainstormCommand, { ...command, action: 'approve' })).toBe(false);
  for (const text of [' ', 'x'.repeat(4001)]) {
    expect(Value.Check(BrainstormCommand, { ...command, action: 'post', text })).toBe(false);
  }
  expect(Value.Check(BrainstormCommand, { ...command, action: 'refine', text: 'Scope' })).toBe(true);
});

it('separates private board reads with unknown usage from content-free notices', () => {
  const notice = { id: 'b1', sequence: 1, state: 'discussing' };
  const detail = {
    ...notice, title: 'Export', updatedAt: '2026-12-18T12:00:00Z', round: 1, remaining: 2,
    guidanceSequence: 1, current: null, previous: null, votes: [], posts: [], nextCursor: null,
    roster: [1, 2].map(peer => ({ peer, model: 'gpt-5', reasoningEffort: null, credits: null })),
    problem: null, publication: null,
  };
  expect(Value.Check(BrainstormDetail, detail)).toBe(true);
  const roster = Array.from({ length: 20 }, (_, i) => ({ ...detail.roster[0], peer: i + 1 }));
  const votes = roster.map(({ peer }) => ({ peer, verdict: 'agree', explanation: 'Checked.' }));
  expect(Value.Check(BrainstormDetail, { ...detail, roster, votes })).toBe(true);
  expect(Value.Check(BrainstormDetail, { ...detail, roster, votes: [{ ...votes[0], peer: 21 }] })).toBe(false);
  expect(Value.Check(BrainstormNotice, notice)).toBe(true);
  expect(Value.Check(BrainstormNotice, detail)).toBe(false);
  expect(Value.Check(BrainstormNotice, { ...notice, displayName: 'Private' })).toBe(false);
});

it('binds renames and recovery to a reviewed command rather than client-provided agent inputs', () => {
  const command = { requestId: 'one', expectedSequence: 8 };
  expect(Value.Check(BrainstormCommand, { ...command, action: 'rename', name: 'New name' })).toBe(true);
  for (const name of [' ', 'a'.repeat(257)]) {
    expect(Value.Check(BrainstormCommand, { ...command, action: 'rename', name })).toBe(false);
  }
  for (const action of ['retry', 'review_saved']) {
    const retry = { ...command, action, planId: 'reviewed', attempt: 1 };
    expect(Value.Check(BrainstormCommand, retry)).toBe(true);
    for (const extra of [{ planId: '' }, { attempt: -1 }, { repository: 'r' }, { token: 'fixture' }, { draft: {} }, { peer: 1 }]) {
      expect(Value.Check(BrainstormCommand, { ...retry, ...extra })).toBe(false);
    }
  }
});

it('includes correction headroom without multiplying it by the roster size', () => {
  expect(brainstormTurns(2)).toEqual({ normal: 5, maximum: 8 });
  expect(brainstormTurns(20)).toEqual({ normal: 41, maximum: 44 });
});
