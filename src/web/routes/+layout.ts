import { startSessionReads } from '../shell/session.js';
import type { LayoutLoad } from './$types';

export const ssr = false;
export const prerender = false;
export const trailingSlash = 'ignore';

export const load: LayoutLoad = ({ depends }) => {
  depends('factory:session');
  return { session: startSessionReads() };
};
