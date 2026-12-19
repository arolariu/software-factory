import { expect } from 'vitest';
import type { checkedRun } from './commands/checked-run.test-helper.js';
import { reviewPath } from './instructions/document-contracts.js';

type World = ReturnType<typeof checkedRun>;
type Operations = Pick<World['commands'], 'act' | 'decide'>;
type Passage = {
  prompt: () => string;
  finish: (path: string, text: string) => Promise<void>;
};

/** The same approved two-piece run, with only the actual provider / local agent work simulated. */
export async function ownerControlsNextFix(
  world: World, commands: Operations, tick: () => Promise<void>, agent: Passage, outcome: 'clean' | 'accept',
) {
  const { store, runId, ports, pull, approve } = world;
  const pieceId = 'p1';
  const owner = { id: 'alice' };
  const control = () => store.reviewControl(runId, pieceId)!;
  const piece = () => store.pieces(runId)[0]!;
  const sessions = () => store.sessions(runId);
  const guidance = 'Check the synthetic offset boundary.';
  const mergeCalls = () => ports.calls.filter((call) => call === 'github.mergePull').length;
  const start = async (role: 'implementer' | 'reviewer') => {
    await tick();
    const session = store.activeSession(runId, role, pieceId);
    expect(session?.headSha).toBe(pull.headSha);
    return session!.id;
  };
  const review = async (attempt: number, clean = false) => {
    await start('reviewer');
    expect(agent.prompt().includes(guidance)).toBe(false);
    if (attempt > 1) expect(agent.prompt().includes(reviewPath(42, pieceId, attempt - 1))).toBe(true);
    const verdict = {
      schemaVersion: 2, pieceId, round: attempt, headSha: pull.headSha, verdict: clean ? 'approve' : 'changes_requested',
      criteriaChecks: [{ index: 1, status: clean ? 'pass' : 'fail', evidence: clean ? 'All rows.' : 'Skipped row.' }],
      findings: clean ? [] : [{
        criterionIndex: 1, severity: 'high', path: 'src/p1.ts', summary: 'Skipped first row.', suggestion: 'Start at zero.',
      }],
    };
    await agent.finish(reviewPath(42, pieceId, attempt), `# Review\n\nChecked offsets.\n\n\`\`\`json\n${JSON.stringify(verdict)}\n\`\`\``);
    if (!clean) ports.state.statuses.set(pull.headSha, [{ context: 'offset-check', state: 'error', url: null }]);
    await tick();
    if (clean && ports.state.copilotReviews.at(-1)?.state === 'pending') {
      ports.copilot.completeReview(pull.number, pull.headSha, []);
      await tick();
    }
  };
  const binding = () => {
    const decision = control().decision!;
    expect(decision?.disposition).toBe('pending');
    return { pieceId, decisionId: decision.id, reviewAttempt: decision.reviewAttempt, expectedHeadSha: decision.branchHeadSha };
  };
  await commands.decide(owner, runId, approve);
  await start('implementer');
  await agent.finish('src/p1.ts', 'export const offset = 1;');
  for (let i = 1; i <= 2; i++) {
    await review(i);
    expect(piece()).toMatchObject({ state: 'revising', roundsUsed: i });
    await agent.finish('src/p1.ts', `export const offset = ${i + 1};`);
  }
  await review(3);
  const before = sessions().length;
  const decisionIds = new Set<string>();
  for (let cycle = 1; cycle <= 2; cycle++) {
    expect(store.run(runId)?.attentionCode).toBe('PIECE_DECISION_REQUIRED');
    const request = {
      ...binding(), action: 'request_fix_review' as const, requestId: `request-${cycle}`, ...(cycle === 1 && { guidance }),
    };
    decisionIds.add(request.decisionId);
    const receipt = await commands.act(owner, runId, request);
    expect(control().ownerCycles).toBe(cycle);
    const id = await start('implementer');
    expect(control().decision).toMatchObject({ disposition: 'claimed', id: request.decisionId, claimedSessionId: id });
    expect(await commands.act(owner, runId, request)).toEqual(receipt);
    expect(piece()).toMatchObject({ state: 'revising', roundsUsed: 2, attempts: 1 });
    const prompt = agent.prompt();
    expect(prompt.includes('Skipped first row.') && prompt.includes('offset-check')).toBe(true);
    expect(prompt.split(guidance).length - 1).toBe(cycle === 1 ? 1 : 0);
    if (cycle === 1) expect(prompt.includes(`source="requester-guidance">\n${guidance}`)).toBe(true);
    await agent.finish('src/p1.ts', `export const offset = ${cycle === 2 ? 0 : 4};`);
    expect(control().decision).toBeNull();
    await review(cycle + 3, cycle === 2 && outcome === 'clean');
  }
  expect(decisionIds.size).toBe(2);
  const extra = sessions().slice(before);
  expect(extra.filter((row) => row.role === 'implementer')).toHaveLength(2);
  expect(extra.filter((row) => row.role === 'reviewer')).toHaveLength(2);
  expect(sessions().filter((row) => row.pieceId === 'p2')).toHaveLength(0);
  expect(piece().roundsUsed).toBe(2);
  expect(control()).toMatchObject({ ownerCycles: 2, automaticClosed: true });
  expect(store.rounds(runId, pieceId).map((round) => round.counted)).toEqual([true, true, false, false, false]);
  if (outcome === 'accept') {
    expect(decisionIds.has(binding().decisionId)).toBe(false);
    await commands.act(owner, runId, { ...binding(), action: 'accept_piece_risk', requestId: 'accept' });
  }
  expect(piece()).toMatchObject({ state: 'ready', openFindings: outcome === 'clean' ? 0 : 2 });
  expect(JSON.stringify(store.activity(runId, 200)).includes(guidance)).toBe(false);
  await tick();
  expect(store.pieces(runId)[1]?.state).toBe('implementing');
  expect(mergeCalls()).toBe(0);
}
