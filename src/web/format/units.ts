// One AI credit is 1e9 nano-AIU, as the server counts it in src/server/runs/copilot/sessions.ts.
const nanoAiuPerCredit = 1e9;
const credits = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });

export function formatAiCredits(nanoAiu: number): string {
  const amount = nanoAiu / nanoAiuPerCredit;
  if (amount > 0 && amount < 0.01) return '< 0.01 AI credits';
  const text = credits.format(amount);
  return `${text} ${text === '1' ? 'AI credit' : 'AI credits'}`;
}
