import type { ApiDto } from '../../shared/api/schemas.js';

export type CopilotCredits = NonNullable<ApiDto<'copilotCatalog'>['credits']>;
export type RailCreditsDisplay =
  | { kind: 'loading'; text: string }
  | { kind: 'unavailable'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'progress'; text: string; percentage: number; used: number; limit: number };

const value = (amount: number) => String(amount);
const resetFormat = new Intl.DateTimeFormat('en-US', {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
});

export function railCreditsResetTooltip(resetsAt: string | null): string | null {
  if (!resetsAt) return null;
  const at = Date.parse(resetsAt);
  return Number.isFinite(at) ? `Resets ${resetFormat.format(at)} UTC` : null;
}

export function railCreditsDisplay(balance: CopilotCredits | null, loading = false): RailCreditsDisplay {
  if (loading) return { kind: 'loading', text: 'Loading credits…' };
  if (!balance || !Number.isFinite(balance.used) || balance.used < 0) {
    return { kind: 'unavailable', text: 'Credits unavailable' };
  }
  if (balance.unlimited) return { kind: 'text', text: `${value(balance.used)} AI credits used · Unlimited` };
  if (balance.limit === null) return { kind: 'text', text: `${value(balance.used)} AI credits used · Limit unavailable` };
  if (!Number.isFinite(balance.limit) || balance.limit < 0) {
    return { kind: 'unavailable', text: 'Credits unavailable' };
  }
  const text = `${value(balance.used)} / ${value(balance.limit)} AI credits`;
  if (balance.limit === 0) return { kind: 'text', text };
  const percentage = Math.min(100, Math.max(0, (balance.used / balance.limit) * 100));
  return { kind: 'progress', text, percentage, used: balance.used, limit: balance.limit };
}
