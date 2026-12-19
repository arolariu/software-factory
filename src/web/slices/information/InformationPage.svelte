<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { useShell } from '../../shell/context.js';
  import PageHeader from '../../shell/layout/PageHeader.svelte';
  import HighlightText from '../../shell/ui/HighlightText.svelte';
  import { DEFAULT_INFORMATION_RECORD, EVIDENCE_CHAIN_STEPS } from './constants.js';
  import InformationReport from './InformationReport.svelte';
  import RuntimeSwitchyard from './RuntimeSwitchyard.svelte';
  import { informationRecords, type InformationRecordId, type InformationSectionId } from './information-content.js';
  import {
    defaultRecordForSection,
    evidenceStepForRecord,
    informationHref,
    matchingExcerpt,
    recordForEvidenceStep,
    runtimeForRecord,
    selectionForRecord,
    type EvidenceChainStepId,
  } from './information-model.js';

  const shell = useShell();
  const records = Object.values(informationRecords);
  let query = $state('');
  const term = $derived(query.trim().toLowerCase());
  const matches = $derived(records.flatMap((record) => {
    const excerpt = matchingExcerpt(record, term);
    return excerpt || record.label.toLowerCase().includes(term) || record.title.toLowerCase().includes(term)
      ? [{ record, excerpt }] : [];
  }));

  function readAddress() {
    const params = new URLSearchParams(location.search);
    return {
      record: records.find(({ id }) => id === params.get('record'))?.id ?? DEFAULT_INFORMATION_RECORD,
      short: params.get('short') === '1',
    };
  }

  const initial = readAddress();
  let selectedRecord = $state<InformationRecordId>(initial.record);
  let short = $state(initial.short);
  const selection = $derived(selectionForRecord(selectedRecord));
  const selectedRuntime = $derived(runtimeForRecord(selectedRecord));
  const activeStep = $derived(evidenceStepForRecord(selectedRecord));

  const evidenceChain = EVIDENCE_CHAIN_STEPS;

  function focusRecord() {
    void tick().then(() => document.querySelector<HTMLElement>('#information-report article:not([inert]) h2')?.focus());
  }

  onMount(() => {
    if (location.hash === '#information-report' && new URLSearchParams(location.search).has('record')) focusRecord();
    const restore = () => {
      const next = readAddress();
      selectedRecord = next.record;
      short = next.short;
    };
    window.addEventListener('popstate', restore);
    return () => window.removeEventListener('popstate', restore);
  });

  function selectRecord(record: InformationRecordId): void {
    selectedRecord = record;
    history.replaceState(history.state, '', informationHref(record, short) + location.hash);
    shell.locationChanged();
  }

  function selectSection(section: InformationSectionId): void {
    selectRecord(defaultRecordForSection(section));
  }

  function selectStep(step: EvidenceChainStepId): void {
    selectRecord(recordForEvidenceStep(step, selectedRuntime));
  }
</script>

<div class="information-page">
  <PageHeader
    title="Information"
    context="How Software Factory turns an issue into a reviewed pull request."
  >
    {#snippet controls()}
      <input type="search" aria-label="Search information" placeholder="Search information" bind:value={query} />
    {/snippet}
    {#snippet actions()}
      <button type="button" onclick={() => { short = !short; selectRecord(selectedRecord); }}>{short ? 'Full descriptions' : 'Short descriptions'}</button>
    {/snippet}
  </PageHeader>

  {#if term}
    <ul class="matches sheet" aria-label="Matching records">
      {#each matches as { record, excerpt } (record.id)}
        <li>
          <button type="button" class="quiet-action" onclick={() => { selectRecord(record.id); query = ''; focusRecord(); }}>
            <strong><HighlightText text={record.label} {query} /></strong>
            <span><HighlightText text={record.title} {query} /></span>
            {#if excerpt}<span class="excerpt"><HighlightText text={excerpt} {query} /></span>{/if}
          </button>
        </li>
      {:else}
        <li class="muted">No records match. Try a runtime or a stage.</li>
      {/each}
    </ul>
  {/if}

  <section class="sheet thesis" aria-labelledby="information-thesis">
    <div class="thesis-copy">
      <h2 id="information-thesis">You approve the plan and decide when to merge.</h2>
      <p>
        For GitHub.com issues, choose GitHub-managed, Factory-managed or BYOC.
        Choose Classic Git for a trusted repository on the factory host. It supports Factory-managed only.
        Each Classic Git run uses a separate clone. You review a local pull request with no hosted checks.
      </p>
    </div>
    <ol class="evidence-chain" aria-label="Software Factory evidence chain">
      {#each evidenceChain as step, index (step.id)}
        <li class:active={activeStep === step.id}>
          <button
            type="button"
            class="chain-step"
            class:active={activeStep === step.id}
            aria-label={step.accessibleLabel}
            aria-pressed={activeStep === step.id}
            onclick={() => selectStep(step.id)}
          >
            <span class="chain-index" data-numeric>{index + 1}</span>
            <span class="chain-label">{step.label}</span>
          </button>
          {#if index < evidenceChain.length - 1}
            <svg class="chain-arrow" viewBox="0 0 12 12" aria-hidden="true">
              <path d="M4 2.5L7.5 6L4 9.5" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" />
            </svg>
          {/if}
        </li>
      {/each}
    </ol>
  </section>

  <RuntimeSwitchyard {selectedRecord} onSelect={selectRecord} />
  <InformationReport {selection} {short} onSelectSection={selectSection} onSelectRecord={selectRecord} />
</div>

<style>
  input { max-inline-size: 100%; min-inline-size: 0; }
  .matches { list-style: none; margin: 0; padding: var(--space-2); max-block-size: 40dvh; overflow: auto; }
  .matches li + li { border-block-start: 1px solid var(--line); }
  .matches button { display: flex; flex-wrap: wrap; gap: var(--space-1) var(--space-3); width: 100%; text-align: start; }
  .matches span { color: var(--ink); font-weight: 400; }
  .matches .excerpt { flex-basis: 100%; color: var(--muted); font-size: var(--text-label); overflow-wrap: anywhere; }
  .information-page {
    container-type: inline-size;
    container-name: information;
    display: grid;
    gap: var(--space-3);
    grid-template-columns: minmax(0, 1fr);
    overflow-anchor: none;
  }
  .thesis {
    display: grid;
    grid-template-columns: minmax(0, 1.3fr) minmax(320px, .7fr);
    min-inline-size: 0;
    overflow: hidden;
  }
  .thesis-copy {
    display: grid;
    align-content: center;
    padding: var(--space-5) 20px;
  }
  h2 {
    max-inline-size: 42ch;
    margin: 0 0 var(--space-2);
    font-size: var(--text-title);
    line-height: 1.12;
    letter-spacing: -.03em;
    text-wrap: balance;
  }
  .thesis p {
    max-inline-size: 72ch;
    margin: 0;
    color: var(--muted);
    font-size: var(--text-roomy);
    line-height: 1.5;
  }
  .evidence-chain {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    align-items: center;
    margin: 0;
    padding: var(--space-4) var(--space-3);
    border-inline-start: 1px solid color-mix(in srgb, var(--surface) 24%, transparent);
    background: var(--rail);
    color: var(--action);
    list-style: none;
  }
  .evidence-chain li {
    position: relative;
    display: flex;
    align-items: center;
    justify-content: center;
    min-inline-size: 0;
  }
  .chain-step {
    display: grid;
    justify-items: center;
    align-content: center;
    gap: var(--space-2);
    inline-size: 100%;
    min-block-size: 62px;
    padding: var(--space-2) var(--space-1);
    border: 0;
    border-radius: var(--radius);
    background: transparent;
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 600;
    text-align: center;
    transition: background-color var(--motion), color var(--motion);
  }
  .chain-step:hover {
    background: var(--selection);
    color: var(--action);
  }
  .chain-step:focus-visible {
    outline: 2px solid var(--link);
    outline-offset: -2px;
    color: var(--action);
  }
  .chain-step.active {
    background: var(--selection);
    color: var(--action-hover);
  }
  .chain-index {
    display: grid;
    place-items: center;
    inline-size: 28px;
    block-size: 28px;
    border: 1px solid var(--stroke);
    border-radius: 99px;
    font-size: var(--text-label);
    font-weight: 700;
    transition: background-color var(--motion), color var(--motion), border-color var(--motion), transform var(--motion);
  }
  .chain-step:hover .chain-index {
    border-color: var(--action);
  }
  .chain-step.active .chain-index {
    border-color: var(--action);
    background: var(--action);
    color: var(--surface);
  }
  .chain-label {
    line-height: 1.2;
  }
  .chain-arrow {
    position: absolute;
    inset-inline-end: -6px;
    inset-block-start: 17px;
    inline-size: 12px;
    block-size: 12px;
    color: var(--muted);
    pointer-events: none;
  }
  @container information (max-width: 920px) {
    .thesis-copy { padding: var(--space-4) 18px; }
    .evidence-chain { padding: var(--space-3) var(--space-2); }
  }
  @container information (max-width: 740px) {
    .thesis { grid-template-columns: 1fr; }
    .thesis-copy { padding: var(--space-4) var(--space-5); }
    .evidence-chain {
      border-inline-start: 0;
      border-block-start: 1px solid color-mix(in srgb, var(--surface) 24%, transparent);
      padding: var(--space-3) var(--space-4);
    }
  }
  @media (max-width: 950px) {
    .thesis { grid-template-columns: 1fr; }
    .evidence-chain {
      border-inline-start: 0;
      border-block-start: 1px solid color-mix(in srgb, var(--surface) 24%, transparent);
    }
  }
  @media (max-width: 520px) {
    .thesis-copy { padding: var(--space-4); }
    h2 { font-size: var(--text-title); }
    .evidence-chain {
      grid-template-columns: repeat(5, minmax(56px, 1fr));
      overflow-x: auto;
      padding-inline: var(--space-2);
    }
  }
  @media (prefers-reduced-motion: reduce) {
    .chain-step, .chain-index { transition: none; }
    .chain-step:hover .chain-index { transform: none; }
  }
</style>
