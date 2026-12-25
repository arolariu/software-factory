import { USD_PER_AI_CREDIT } from '../../shell/constants.js';

interface Usage {
  credits: number | null;
  unmeasuredSessions: number | null;
  sessions?: number;
  runs?: number;
}

const usd = new Intl.NumberFormat('en-US', { maximumSignificantDigits: 12 });

/** Describe only the counts reported for this mark; partial costs are lower bounds. */
export function usageTooltip(title: string, usage: Usage | undefined, note = '') {
  const details: string[] = [];
  if (!usage) details.push('Not reported');
  else {
    const { credits, sessions, runs, unmeasuredSessions } = usage;
    const prefix = unmeasuredSessions === 0 ? '' : '≥ ';
    details.push(credits === null ? 'Not measured'
      : `${prefix}${credits} AI credits · Est. ${prefix}$${usd.format(credits * USD_PER_AI_CREDIT)} USD`);
    const counts = [];
    if (sessions !== undefined) counts.push(`${sessions} session${sessions === 1 ? '' : 's'}`);
    if (runs !== undefined) counts.push(`${runs} run${runs === 1 ? '' : 's'}`);
    if (counts.length) details.push(counts.join(' · '));
    if (unmeasuredSessions === null) details.push('Measurement coverage not reported');
    else if (unmeasuredSessions) details.push(`${unmeasuredSessions} unmeasured session${unmeasuredSessions === 1 ? '' : 's'}`);
    else if (credits !== null) details.push('Fully measured');
  }
  if (note) details.push(note);
  details.push('Click or press Enter to drill down');
  return { text: title, detail: details.join('\n') };
}
