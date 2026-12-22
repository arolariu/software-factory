import {
  MIN_DISPLAY_CREDIT_AMOUNT,
  USD_PER_AI_CREDIT,
} from '../constants.js';

export { USD_PER_AI_CREDIT };

export function hiddenCharactersLabel(count: number): string {
  return count === 1 ? '1 hidden character' : `${count} hidden characters`;
}

const credits = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2 });
const lowerBound = new Intl.NumberFormat('en-US', { maximumFractionDigits: 2, roundingMode: 'floor' });

export function creditText(value: number | null, missing: number): string {
  if (value === null) return '—';
  if (value > 0 && value < MIN_DISPLAY_CREDIT_AMOUNT) return missing > 0 ? '> 0' : '< 0.01';
  return missing > 0 ? `≥ ${lowerBound.format(value)}` : credits.format(value);
}

const usd = new Intl.NumberFormat('en-US', {
  style: 'currency', currency: 'USD', minimumFractionDigits: 2, maximumFractionDigits: 2,
});

/** Formats an estimated USD currency string (`1` AI credit = `$0.01`), or `null` when unmeasured/invalid. */
export function formatAiCreditsUsdEstimate(measuredCredits: number | null | undefined): string | null {
  if (measuredCredits === null || measuredCredits === undefined || !Number.isFinite(measuredCredits) || measuredCredits < 0) return null;
  if (measuredCredits === 0) return usd.format(0);
  const amount = measuredCredits * USD_PER_AI_CREDIT;
  if (amount < MIN_DISPLAY_CREDIT_AMOUNT) return '< $0.01';
  return usd.format(amount);
}
