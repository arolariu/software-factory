export const runtimes = ['byoc', 'factory_managed', 'github_managed'] as const;

export type Runtime = (typeof runtimes)[number];

export function normalizeRuntime(value: unknown): Runtime | null {
  return typeof value === 'string' ? runtimes.find((runtime) => runtime === value) ?? null : null;
}
