import type { InformationDefaultsDto, InformationOverrideDto, InformationSettingsDto } from '../../../shared/slices/repository-information/configuration.js';

export const packProblems = {
  PACK_REVIEW_CHANGED: 'The review expired or the required files changed. Review again. Verified files are kept.',
  PACK_MISSING: 'A required index file is missing. Review downloads again or provision the pack offline.',
  PACK_BUSY: 'Pack storage is busy. Wait for other transfers to finish, then retry.',
  PACK_FULL: 'Free space on the factory host. Check the limits in Factory defaults under Pack storage.',
  INVALID_PACK: 'Index files failed verification. Check the pinned sources and repair the pack store offline before retrying.',
  PACK_DOWNLOAD_FAILED: 'Pack download failed. Check the factory’s connection to the listed sources or provision the files offline.',
  PACK_STORAGE_FAILED: 'Cannot read or save index files. Check the factory data directory permissions and free space.',
  PACK_TIMEOUT: 'Pack download timed out. Check the factory’s connection or provision the files offline.',
};

export function size(bytes: number) {
  return bytes >= 1_000_000 ? `${(bytes / 1_000_000).toFixed(1)} MB` : `${bytes.toLocaleString()} bytes`;
}

export function resolved(base: InformationSettingsDto, draft: InformationOverrideDto): InformationSettingsDto {
  return {
    formats: draft.formats === undefined ? base.formats : draft.formats,
    model: draft.model ?? base.model,
    retrieval: { ...base.retrieval, ...draft.retrieval },
    ranking: { ...base.ranking, ...draft.ranking, weights: { ...base.ranking.weights, ...draft.ranking?.weights } },
  };
}

export function sameSettings(a: InformationOverrideDto, b: InformationOverrideDto) {
  const ordered = (_: string, value: unknown) => value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value;
  return JSON.stringify(a, ordered) === JSON.stringify(b, ordered);
}

export const channels = ['exact', 'lexical', 'semantic'] as const;

function checkChannels({ retrieval, ranking }: InformationSettingsDto, limits: InformationDefaultsDto['catalog']['limits']) {
  if (!channels.some(key => retrieval[key])) return 'Enable at least one direct channel: Exact, Lexical or Semantic.';
  for (const key of channels) {
    const weight = ranking.weights[key];
    const positive = weight >= limits.weight.minimum && weight <= limits.weight.maximum;
    if (retrieval[key] ? !positive : weight !== 0) {
      return `Check the ${key} weight. Use ${limits.weight.minimum} to ${limits.weight.maximum} when enabled, or 0 when off.`;
    }
  }
  return '';
}

export function validation(settings: InformationSettingsDto, { limits, models }: InformationDefaultsDto['catalog']) {
  const { formats, retrieval, ranking } = settings;
  const model = models.find(entry => entry.id === settings.model);
  if (!model?.ready) return 'Choose an available embedding model.';
  if (formats?.length === 0) return 'Choose a format or use automatic detection.';
  const invalid = checkChannels(settings, limits);
  if (invalid) return invalid;
  const fields = ['perChannel', 'graphSeeds', 'graphFanOut', 'constant', 'limit', 'corroborationRank'] as const;
  const values = { ...retrieval, ...ranking };
  for (const key of fields) {
    const n = values[key];
    if (!Number.isInteger(n) || n < limits[key].minimum || n > limits[key].maximum) {
      return `Use a whole number from ${limits[key].minimum} to ${limits[key].maximum} for the highlighted field.`;
    }
  }
  if (!(ranking.threshold >= model.minimumThreshold && ranking.threshold <= limits.scoreMaximum &&
    ranking.corroboration >= model.minimumCorroboration && ranking.corroboration <= ranking.threshold)) {
    return `Threshold: ${model.minimumThreshold} to ${limits.scoreMaximum}. Corroboration: ${model.minimumCorroboration} up to the threshold.`;
  }
  return '';
}
