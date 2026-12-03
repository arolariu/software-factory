// One AI credit is 1e9 nano-AIU, as the server counts it in src/server/runs/copilot/sessions.ts.
const nanoAiuPerCredit = 1e9;
const credits = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const unitNames = new Map<string, readonly [string, string]>([
  ['ai_credits', ['AI credit', 'AI credits']],
  ['premium_requests', ['premium request', 'premium requests']],
]);

export function formatUsage(amount: number, unit: string): string {
  const pair = unitNames.get(unit);
  if (!pair) return 'Usage unit not recognized';
  const [one, many] = pair;
  if (amount > 0 && amount < 0.01) return `< 0.01 ${many}`;
  const text = credits.format(amount);
  return `${text} ${text === '1' ? one : many}`;
}

export function formatAiCredits(nanoAiu: number): string {
  return formatUsage(nanoAiu / nanoAiuPerCredit, 'ai_credits');
}
