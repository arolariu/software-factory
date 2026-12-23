import { expect, it } from 'vitest';
import { readCopilotUsage } from './usage.js';

it('reads complete AI credits and premium requests, and nothing else', () => {
  expect(readCopilotUsage({ aiCreditsStatus: 'complete', totalNanoAiu: 5, totalPremiumRequestCost: 1.5 }))
    .toEqual({ nanoAiu: 5, premiumRequests: 1.5 });
  expect(readCopilotUsage({ aiCreditsStatus: 'partial', totalNanoAiu: 5 })).toBeNull();
  expect(readCopilotUsage({ aiCreditsStatus: 'complete', totalNanoAiu: -1, totalPremiumRequestCost: 2 }))
    .toEqual({ nanoAiu: null, premiumRequests: 2 });
  expect(readCopilotUsage(null)).toBeNull();
});
