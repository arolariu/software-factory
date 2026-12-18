import type { Reroute } from '@sveltejs/kit/hooks';
import { portalPath } from './shell/routing/routes.js';

export const reroute: Reroute = ({ url }) => portalPath(url.pathname);
