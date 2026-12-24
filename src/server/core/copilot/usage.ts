import Type from 'typebox';
import Value from 'typebox/value';

const measures = Type.Object({
  aiCreditsStatus: Type.Optional(Type.Unknown()),
  totalNanoAiu: Type.Optional(Type.Unknown()),
  totalPremiumRequestCost: Type.Optional(Type.Unknown()),
});
const amount = { minimum: 0, maximum: Number.MAX_SAFE_INTEGER };
const whole = Type.Integer(amount);
const fractional = Type.Number(amount);

/** Extracts verified `nanoAiu` and/or `premiumRequests` metrics from a raw Copilot SDK usage payload. */
export function readCopilotUsage(raw: unknown) {
  if (!Value.Check(measures, raw)) return null;
  const nanoAiu = raw.aiCreditsStatus === 'complete' && Value.Check(whole, raw.totalNanoAiu) ? raw.totalNanoAiu : null;
  const premiumRequests = Value.Check(fractional, raw.totalPremiumRequestCost) ? raw.totalPremiumRequestCost : null;
  return nanoAiu === null && premiumRequests === null ? null : { nanoAiu, premiumRequests };
}
