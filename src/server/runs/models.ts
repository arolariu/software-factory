const families: readonly (readonly [RegExp, string])[] = [
  [/^(gpt|o\d|chatgpt|codex)/i, 'openai'],
  [/^claude/i, 'anthropic'],
  [/^gemini/i, 'google'],
  [/^grok/i, 'xai'],
  [/^(mai|phi)/i, 'microsoft'],
];

export function modelFamily(modelId: string): string {
  return families.find(([pattern]) => pattern.test(modelId))?.[1] ?? modelId.toLowerCase().replace(/[-.].*/s, '');
}

export function pickReviewer(implementer: string, enabled: readonly string[]): { model: string; sameFamily: boolean } {
  const family = modelFamily(implementer);
  const other = enabled.find((model) => modelFamily(model) !== family);
  return other === undefined ? { model: implementer, sameFamily: true } : { model: other, sameFamily: false };
}
