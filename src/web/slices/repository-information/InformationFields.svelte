<script lang="ts">
  import type { InformationDefaultsDto, InformationOverrideDto, InformationSettingsDto } from '../../../shared/slices/repository-information/configuration.js';
  import { channels, size } from './settings.js';

  let { catalog, value, draft, factory, update }: {
    catalog: InformationDefaultsDto['catalog'];
    value: InformationSettingsDto;
    draft: InformationOverrideDto;
    factory: boolean;
    update: (draft: InformationOverrideDto) => void;
  } = $props();
  const limits = $derived(catalog.limits);
  const model = $derived(catalog.models.find(item => item.id === value.model)!);
  const formats = $derived(value.formats ?? catalog.formats.map(item => item.id));
  const labels = { exact: 'Exact', lexical: 'Lexical', semantic: 'Semantic', graph: 'Verified links' };
  const retrieval = { perChannel: 'Candidates per channel', graphSeeds: 'Link seeds', graphFanOut: 'Links per seed' };
  const ranking = { constant: 'Rank constant', limit: 'Result limit', corroborationRank: 'Corroboration rank' };
  type Channel = keyof typeof labels;
  function change(edit: (copy: InformationOverrideDto) => void) {
    const copy = structuredClone(draft);
    edit(copy);
    if (copy.ranking?.weights && !Object.keys(copy.ranking.weights).length) delete copy.ranking.weights;
    if (copy.ranking && !Object.keys(copy.ranking).length) delete copy.ranking;
    if (copy.retrieval && !Object.keys(copy.retrieval).length) delete copy.retrieval;
    update(copy);
  }
  function set<T, K extends keyof T>(group: T, key: K, entry: T[K] | undefined) {
    if (entry === undefined) delete group[key];
    else group[key] = entry;
  }
  function setFormats(ids?: string[] | null) {
    change(copy => set(copy, 'formats', ids?.toSorted() ?? ids));
  }
  function weight(copy: InformationOverrideDto, key: keyof typeof value.ranking.weights, n?: number) {
    set((copy.ranking ??= {}).weights ??= {}, key, n);
  }
  function toggle(key: Channel, checked?: boolean) {
    change(copy => {
      set(copy.retrieval ??= {}, key, checked);
      if (key !== 'graph' && checked !== undefined && checked !== value.retrieval[key]) {
        weight(copy, key, checked ? catalog.release.ranking.weights[key] || limits.weight.minimum : 0);
      }
    });
  }
</script>

{#snippet origin(label: string, inherited: boolean, set: (pin: boolean) => void)}
  {#if !factory}
    <span class="origin">
      <span class="muted">{inherited ? 'Factory default' : 'Override'}</span>
      <button type="button" class="quiet-action" class:custom={!inherited}
        aria-label={`${inherited ? 'Override' : 'Use default for'} ${label}`} onclick={() => set(inherited)}>
        {inherited ? 'Override' : 'Use default'}
      </button>
    </span>
  {/if}
{/snippet}

{#snippet numberField(label: string, n: number, changed: number | undefined, range: { minimum: number; maximum: number },
  edit: (n?: number) => void, decimal = false)}
  <div class="line">
    <label class="number">{label}
      <input type="number" required min={range.minimum} max={range.maximum} step={decimal ? 'any' : 1}
        value={n} oninput={event => edit(event.currentTarget.valueAsNumber)} />
    </label>
    {@render origin(label, changed === undefined, pin => edit(pin ? n : undefined))}
  </div>
{/snippet}

<div class="part">
  <div class="line">
    <h3>Languages and documents</h3>
    {@render origin('Languages and documents', draft.formats === undefined, pin => setFormats(pin ? value.formats : undefined))}
  </div>
  <div class="formats">
    {#each catalog.formats as format (format.id)}
      <label title={format.suffixes.join(', ')}>
        <input type="checkbox" checked={formats.includes(format.id)}
          onchange={event => setFormats(event.currentTarget.checked ? [...formats, format.id] : formats.filter(id => id !== format.id))} />
        {format.label}
      </label>
    {/each}
  </div>
  <div class="line">
    {#if value.formats === null}<span>Automatic detection</span>
    {:else}<button type="button" class="quiet-action" onclick={() => setFormats(null)}>Use automatic detection</button>{/if}
    <span class="muted">Selecting a format never approves a folder.</span>
  </div>
</div>
<div class="part">
  <div class="line">
    <label for="embedding-model"><strong>Embedding model</strong></label>
    {@render origin('Embedding model', !draft.model, pin => change(copy => set(copy, 'model', pin ? value.model : undefined)))}
  </div>
  <select id="embedding-model" value={value.model} aria-describedby="model-details"
    onchange={event => change(copy => { copy.model = event.currentTarget.value; })}>
    {#each catalog.models as item (item.id)}
      <option value={item.id} disabled={!item.ready}>
        {item.id === model.id ? item.label : `${item.label} · ${size(item.bytes)}`}
      </option>
    {/each}
  </select>
  <p class="muted" id="model-details">
    Model size: {size(model.bytes)}. Runs locally. Changing models requires re-indexing.
    {#if catalog.models.some(item => !item.ready)}Disabled models are on hold after failing tests for unsupported queries.{/if}
  </p>
</div>
<details>
  <summary><strong>Retrieval</strong> <span class="muted">{`${value.retrieval.perChannel} candidates per channel`}</span></summary>
  {#each [...channels, 'graph'] as key}
    {@const channel = key as Channel}
    <div class="line">
      <label>
        <input type="checkbox" checked={value.retrieval[channel]} onchange={event => toggle(channel, event.currentTarget.checked)} />
        {labels[channel]}
      </label>
      {@render origin(labels[channel], draft.retrieval?.[channel] === undefined, pin => toggle(channel, pin ? value.retrieval[channel] : undefined))}
    </div>
  {/each}
  <p class="muted">Switching a direct channel also sets its ranking weight. Keep at least one direct channel on.</p>
  {#each Object.entries(retrieval) as [field, label]}
    {@const key = field as keyof typeof retrieval}
    {@render numberField(label, value.retrieval[key], draft.retrieval?.[key], limits[key],
      n => change(copy => set(copy.retrieval ??= {}, key, n)))}
  {/each}
</details>
<details>
  <summary><strong>Ranking</strong> <span class="muted">{`Reciprocal rank fusion · ${value.ranking.limit} results`}</span></summary>
  {#each channels as key}
    {@render numberField(`${labels[key]} weight`, value.ranking.weights[key], draft.ranking?.weights?.[key],
      { minimum: value.retrieval[key] ? limits.weight.minimum : 0, maximum: value.retrieval[key] ? limits.weight.maximum : 0 },
      n => change(copy => weight(copy, key, n)), true)}
  {/each}
  {#each Object.entries(ranking) as [field, label]}
    {@const key = field as keyof typeof ranking}
    {@render numberField(label, value.ranking[key], draft.ranking?.[key], limits[key],
      n => change(copy => set(copy.ranking ??= {}, key, n)))}
  {/each}
  {@render numberField('Semantic threshold', value.ranking.threshold, draft.ranking?.threshold,
    { minimum: model.minimumThreshold, maximum: limits.scoreMaximum },
    n => change(copy => set(copy.ranking ??= {}, 'threshold', n)), true)}
  {@render numberField('Corroboration score', value.ranking.corroboration, draft.ranking?.corroboration,
    { minimum: model.minimumCorroboration, maximum: value.ranking.threshold },
    n => change(copy => set(copy.ranking ??= {}, 'corroboration', n)), true)}
  <p class="muted">Lower scores require independent agreement. Weak evidence may return fewer results.</p>
</details>
<details>
  <summary><strong>Fixed limits</strong> <span class="muted">{`${model.maxTokens} tokens · ${model.dimensions} dimensions`}</span></summary>
  <p>{`${size(limits.passageBytes)} per passage · ${size(limits.maxSourceBytes)} per source file ·
    Link depth: ${limits.graphHops} · Observation limit: ${limits.observations}`}</p>
  <p>{catalog.formats.map(item => `${item.label} (${item.suffixes.join(', ')})`).join(' · ')}</p>
</details>

<style>
  .part, details { padding-block: var(--space-3); border-block-end: 1px solid var(--line); }
  .part:first-child { padding-block-start: 0; }
  h3, p { margin: 0; }
  h3, strong { font-size: var(--text-section); font-weight: 650; }
  .line, label, .formats { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); }
  .line { justify-content: space-between; }
  .formats { gap: var(--space-1) var(--space-5); margin-block: var(--space-2); }
  label { min-block-size: var(--target); cursor: pointer; }
  input[type='checkbox'] { margin: 0; min-height: 16px; inline-size: 16px; accent-color: var(--action); }
  .number { flex: 1; justify-content: space-between; min-inline-size: min(100%, 14rem); }
  input[type='number'] { inline-size: 6.5rem; padding: var(--space-1); font-variant-numeric: tabular-nums; }
  input:invalid { border-color: var(--danger); }
  select { inline-size: 100%; margin-block: var(--space-2); }
  summary { cursor: pointer; padding-block: var(--space-1); }
  summary:hover { background: var(--quiet); }
  summary:focus-visible { outline: 2px solid var(--link); }
  summary span { margin-inline-start: var(--space-2); }
  .muted, .origin { font-size: var(--text-label); }
  .origin button { font-size: inherit; min-height: var(--target); padding: 0 var(--space-2); }
  .custom { color: var(--action); background: var(--selection); }
  details .line, details p { margin-block: var(--space-2); }
</style>
