import { randomUUID } from 'node:crypto';
import Value from 'typebox/value';
import type { Requester } from '../../../shared/core/types.js';
import {
  informationLimits, informationOverride, informationSettings, type InformationConfigurationDto,
  type InformationDefaultsDto, type InformationImpactDto, type InformationOverrideDto, type InformationProposalDto,
  type InformationSettingsDto, type SaveInformationConfigurationDto, type SaveInformationDefaultsDto,
} from '../../../shared/slices/repository-information/configuration.js';
import { ApiFailure } from '../../core/http/problems.js';
import { canonicalJson, sha256Hex } from '../../core/security/digest.js';
import { languagePacks } from './catalog.js';
import { defaultRecipe, ownerReady, recipes } from './model-catalog.js';
import { checkedRankingPolicy, defaultRankingPolicy, queryPolicyVersion } from './ranking.js';
import { checkedRetrievalPolicy, defaultRetrievalPolicy } from './retrieval.js';
import type { informationStore } from './store.js';
import type { InformationDeps, Pack } from './types.js';

type Store = ReturnType<typeof informationStore>['configuration'];
type Binding = { id: string; generation: number; key: string };
type Change = ReturnType<typeof change>;

function releaseSettings(): InformationSettingsDto {
  const { model, weights, threshold, corroboration, corroborationRank, constant, limit } = defaultRankingPolicy(defaultRecipe.id);
  return { formats: null, model, retrieval: defaultRetrievalPolicy,
    ranking: { weights, threshold, corroboration, corroborationRank, constant, limit } };
}

function cost({ id, label, version, files }: Pack) {
  return { id, label, version, bytes: files.reduce((total, file) => total + file.bytes, 0) };
}

function catalog() {
  return {
    release: releaseSettings(), limits: informationLimits,
    formats: languagePacks.map(pack => ({ ...cost(pack), suffixes: [...pack.suffixes] })),
    models: recipes.map(pack => {
      const { threshold, corroboration } = defaultRankingPolicy(pack.id);
      return { ...cost(pack), ready: ownerReady(pack), maxTokens: pack.maxTokens, dimensions: pack.descriptor.dimensions,
        minimumThreshold: threshold, minimumCorroboration: corroboration };
    }),
  };
}

function validate(settings: InformationSettingsDto) {
  const { formats, model, ranking } = settings;
  if (!recipes.some(pack => pack.id === model && ownerReady(pack)) ||
      formats?.some(id => !languagePacks.some(pack => pack.id === id))) throw new ApiFailure('INVALID_REQUEST');
  const retrieval = checkedRetrievalPolicy(settings.retrieval);
  try {
    const checked = checkedRankingPolicy({ ...ranking, model, version: queryPolicyVersion }, retrieval);
    return { model, formats: formats && formats.toSorted(), retrieval, ranking: { ...ranking, weights: checked.weights } };
  } catch {
    throw new ApiFailure('INVALID_REQUEST');
  }
}

export function effective(defaults: InformationSettingsDto, override: InformationOverrideDto): InformationSettingsDto {
  if (!Value.Check(informationSettings, defaults) || !Value.Check(informationOverride, override)) throw new ApiFailure('INVALID_REQUEST');
  return validate({
    formats: override.formats === undefined ? defaults.formats : override.formats,
    model: override.model ?? defaults.model,
    retrieval: { ...defaults.retrieval, ...override.retrieval },
    ranking: { ...defaults.ranking, ...override.ranking,
      weights: { ...defaults.ranking.weights, ...override.ranking?.weights } },
  });
}

export function bindings(deps: InformationDeps, owner: Requester): Binding[] {
  if (!deps.bindings) throw new ApiFailure('CAPABILITY_UNAVAILABLE');
  return deps.bindings(owner).map(({ id, generation, host, repositoryId }) => ({
    id, generation, key: sha256Hex(canonicalJson([host, repositoryId])),
  })).sort((a, b) => a.id < b.id ? -1 : 1);
}

function connection(deps: InformationDeps, owner: Requester, id: string) {
  const target = bindings(deps, owner).find(item => item.id === id);
  if (!target) throw new ApiFailure('NOT_FOUND');
  if (deps.localGeneration && deps.localGeneration(owner, id) !== target.generation) throw new ApiFailure('ACCESS_DENIED');
  return target;
}

export function factorySettings(store: Store) {
  const row = store.defaults();
  return row ? { revision: row.revision, settings: validate(row.settings) } : { revision: 0, settings: releaseSettings() };
}

export function configured(store: Store, target: Binding, defaults = factorySettings(store)) {
  const local = store.read(target.id, target.generation, target.key);
  const settings = effective(defaults.settings, local.override);
  return { ...target, ...local, settings, defaults, binding: sha256Hex(canonicalJson(target)) };
}

function change(before: ReturnType<typeof configured>, after: InformationSettingsDto) {
  const rebuild = before.settings.model !== after.model || canonicalJson(before.settings.formats) !== canonicalJson(after.formats);
  const query = canonicalJson([before.settings.retrieval, before.settings.ranking]) !== canonicalJson([after.retrieval, after.ranking]);
  const enabled = before.settings.formats ?? languagePacks.map(pack => pack.id);
  const formats = after.formats;
  const narrowed = formats && enabled.some(id => !formats.includes(id)) ? formats : null;
  return { before, rebuild, query, narrowed };
}

function impact(deps: InformationDeps, store: Store, owner: Requester, proposal: InformationProposalDto) {
  const current = factorySettings(store);
  if (current.revision !== proposal.expectedRevision) throw new ApiFailure('ACTION_UNAVAILABLE');
  const settings = effective(proposal.settings, {});
  const compared = bindings(deps, owner).map(target => {
    const before = configured(store, target, current);
    return change(before, effective(settings, before.override));
  });
  const digest = sha256Hex(canonicalJson([owner.id, proposal, compared.map(({ before }) => [before.binding, before.revision])]));
  const changes = compared.filter(item => item.query || item.rebuild);
  return { settings, changes, digest };
}

function persist(store: Store, { before, rebuild, query, narrowed }: Change, override?: InformationOverrideDto) {
  if (narrowed) store.narrow(before.id, before.generation, before.key, narrowed);
  store.write(before.id, before.generation, before.key, before.revision + Number(!!override), override ?? before.override,
    rebuild ? randomUUID() : before.processingRevision, query ? randomUUID() : before.queryRevision);
}

export function configurationService(deps: InformationDeps, store: Store, invalidate: (id: string, rebuild: boolean) => void) {
  function defaults(): InformationDefaultsDto {
    return { version: 1, ...factorySettings(store), catalog: catalog() };
  }
  function configuration(owner: Requester, id: string): InformationConfigurationDto {
    const current = configured(store, connection(deps, owner, id));
    const { binding, generation, revision, override, settings } = current;
    return { version: 1, connectionId: id, generation, binding, revision, override, effective: settings,
      defaults: current.defaults.settings, defaultsRevision: current.defaults.revision, catalog: catalog() };
  }
  function previewDefaults(owner: Requester, proposal: InformationProposalDto): InformationImpactDto {
    const { changes, digest } = impact(deps, store, owner, proposal);
    return { version: 1, digest, affected: changes.map(({ before, rebuild }) => ({ connectionId: before.id, rebuild })) };
  }
  const updateDefaults = deps.db.transaction((owner: Requester, command: SaveInformationDefaultsDto) => {
    const { requestId, previewDigest, version, expectedRevision, settings } = command;
    if (!store.begin(requestId, [owner.id, 'defaults', command])) return [];
    const result = impact(deps, store, owner, { version, expectedRevision, settings });
    if (previewDigest !== result.digest) throw new ApiFailure('ACTION_UNAVAILABLE');
    for (const item of result.changes) persist(store, item);
    store.saveDefaults(result.settings);
    store.finish(requestId, true);
    return result.changes;
  });
  const updateConfiguration = deps.db.transaction((owner: Requester, id: string, command: SaveInformationConfigurationDto) => {
    const before = configured(store, connection(deps, owner, id));
    if (command.binding !== before.binding) throw new ApiFailure('ACTION_UNAVAILABLE');
    if (!store.begin(command.requestId, [owner.id, id, command])) return;
    if (command.expectedRevision !== before.revision || command.defaultsRevision !== before.defaults.revision) {
      throw new ApiFailure('ACTION_UNAVAILABLE');
    }
    const item = change(before, effective(before.defaults.settings, command.override));
    persist(store, item, command.override);
    store.finish(command.requestId, true);
    return item;
  });
  return {
    defaults, configuration, previewDefaults,
    saveDefaults(owner: Requester, command: SaveInformationDefaultsDto) {
      for (const { before, rebuild } of updateDefaults.immediate(owner, command)) invalidate(before.id, rebuild);
      return defaults();
    },
    saveConfiguration(owner: Requester, id: string, command: SaveInformationConfigurationDto) {
      const item = updateConfiguration.immediate(owner, id, command);
      if (item && (item.rebuild || item.query)) invalidate(id, item.rebuild);
      return configuration(owner, id);
    },
  };
}
