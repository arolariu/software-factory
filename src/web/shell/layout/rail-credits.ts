import type { CopilotCatalogDto } from '../../../shared/slices/identity/schemas.js';

/** Copilot AI credit balance descriptor returned by `/api/copilot/accounts/:id/catalog`. */
export type CopilotCredits = NonNullable<CopilotCatalogDto['credits']>;

/** Normalized display state for the rail AI credits meter. */
export type RailCreditsDisplay =
  | { kind: 'loading'; text: string }
  | { kind: 'unavailable'; text: string }
  | { kind: 'text'; text: string }
  | { kind: 'progress'; text: string; percentage: number; used: number; limit: number };

const value = (amount: number) => String(amount);
const resetFormat = new Intl.DateTimeFormat('en-US', {
  year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', timeZone: 'UTC',
});

/** Formats a UTC tooltip string describing when the Copilot credit allowance resets, or `null` if absent/invalid. */
export function railCreditsResetTooltip(resetsAt: string | null): string | null {
  if (!resetsAt) return null;
  const at = Date.parse(resetsAt);
  return Number.isFinite(at) ? `Resets ${resetFormat.format(at)} UTC` : null;
}

/** Computes the rail credit balance text and clamped progress bar percentage. */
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
