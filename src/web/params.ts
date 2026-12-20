import { defineParams } from '@sveltejs/kit/params';
// Kit evaluates matchers directly in Node before Vite resolves the application graph.
import { OPAQUE_ID_PATTERN } from '../shared/core/constants.ts';

const opaque = new RegExp(OPAQUE_ID_PATTERN);

export const params = defineParams({
  opaque: (value) => opaque.test(value) ? value : undefined,
  workbench: (value) => {
    if (value === 'tasks') return 'issues';
    return value === 'issues' || value === 'pull-requests' || value === 'runs' ? value : undefined;
  },
  portal: (value) => /^(api|auth|assets|healthz)(\/|$)/i.test(value) ? undefined : value,
});
