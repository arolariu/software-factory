import { expect, it } from 'vitest';
import { modelFamily, pickReviewer } from './models.js';

it.each([
  ['gpt-5', 'openai'], ['GPT-4.1', 'openai'], ['o3-mini', 'openai'], ['o1', 'openai'], ['chatgpt-4o-latest', 'openai'],
  ['codex-mini-latest', 'openai'], ['claude-sonnet-4.5', 'anthropic'], ['Claude-Opus-4.1', 'anthropic'], ['gemini-2.5-pro', 'google'],
  ['grok-code-fast-1', 'xai'], ['mai-ds-r1', 'microsoft'], ['Phi-4-reasoning', 'microsoft'],
])('maps %s to the %s family', (model, family) => {
  expect(modelFamily(model)).toBe(family);
});

it.each([['Llama-3.3-70B', 'llama'], ['mistral.large-2411', 'mistral'], ['qwen', 'qwen'], ['oswald-2', 'oswald']])(
  'names an unknown family by the lowercase text before the first dash or dot (%s)', (model, family) => {
    expect(modelFamily(model)).toBe(family);
  },
);

it('picks the first enabled model of another family as the reviewer', () => {
  expect(pickReviewer('claude-sonnet-4.5', ['claude-opus-4.1', 'gpt-5', 'gemini-2.5-pro'])).toEqual({ model: 'gpt-5', sameFamily: false });
});

it("reviews with the implementer's own model when no other family is enabled", () => {
  expect(pickReviewer('gpt-5', ['gpt-4.1', 'o3'])).toEqual({ model: 'gpt-5', sameFamily: true });
  expect(pickReviewer('gpt-5', [])).toEqual({ model: 'gpt-5', sameFamily: true });
});
