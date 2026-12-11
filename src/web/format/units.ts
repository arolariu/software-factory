// One AI credit is 1e9 nano-AIU, as the server counts it in src/server/runs/factory-managed/local-sessions.ts.
const nanoAiuPerCredit = 1e9;
const credits = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const usd = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2,
});
export const USD_PER_AI_CREDIT = 0.01;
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

export function formatAiCreditsUsdEstimate(measuredCredits: number | null | undefined): string | null {
  if (measuredCredits === null || measuredCredits === undefined || !Number.isFinite(measuredCredits) || measuredCredits < 0) return null;
  if (measuredCredits === 0) return usd.format(0);
  const amount = measuredCredits * USD_PER_AI_CREDIT;
  if (amount < 0.01) return '< $0.01';
  return usd.format(amount);
}
