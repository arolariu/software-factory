import type { ApiDto } from '../../shared/api/schemas.js';
import { readPortal } from '../portal-read.js';

export async function issueAction(
  connectionId: string,
  issueKey: string,
  input: ApiDto<'issueAction'>,
  signal: AbortSignal,
): Promise<ApiDto<'issueActionResult'>> {
  const { csrfToken } = await readPortal<ApiDto<'csrf'>>('/api/auth/csrf', signal);
  return readPortal<ApiDto<'issueActionResult'>>(
    `/api/connections/${encodeURIComponent(connectionId)}/issues/${encodeURIComponent(issueKey)}/actions`,
    signal,
    {
      method: 'POST',
      headers: { 'X-CSRF-Token': csrfToken, 'Content-Type': 'application/json' },
      body: JSON.stringify(input),
    },
  );
}
