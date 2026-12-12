<script lang="ts">
  import PageHeader from '../shell/PageHeader.svelte';
  import InformationReport from './InformationReport.svelte';
  import RuntimeSwitchyard from './RuntimeSwitchyard.svelte';
  import type { InformationRecordId, InformationSectionId } from './information-content.js';
  import {
    defaultRecordForSection,
    evidenceStepForRecord,
    recordForEvidenceStep,
    runtimeForRecord,
    selectionForRecord,
    type EvidenceChainStepId,
  } from './information-model.js';

  let selectedRecord = $state<InformationRecordId>('runtime-contract');
  const selection = $derived(selectionForRecord(selectedRecord));
  const selectedRuntime = $derived(runtimeForRecord(selectedRecord));
  const activeStep = $derived(evidenceStepForRecord(selectedRecord));

  const evidenceChain: readonly {
    id: EvidenceChainStepId;
    label: string;
    accessibleLabel: string;
  }[] = [
    { id: 'intent', label: 'Intent', accessibleLabel: 'Step 1: Intent — open work item record' },
    { id: 'route', label: 'Route', accessibleLabel: 'Step 2: Route — open runtime contract' },
    { id: 'work', label: 'Work', accessibleLabel: 'Step 3: Work — open production work stage' },
    { id: 'review', label: 'Review', accessibleLabel: 'Step 4: Review — open review stage' },
    { id: 'proof', label: 'Proof', accessibleLabel: 'Step 5: Proof — open pull request record' },
  ];

  function selectRecord(record: InformationRecordId): void {
    selectedRecord = record;
  }

  function selectSection(section: InformationSectionId): void {
    selectedRecord = defaultRecordForSection(section);
  }

  function selectStep(step: EvidenceChainStepId): void {
    selectedRecord = recordForEvidenceStep(step, selectedRuntime);
  }
</script>

<div class="information-page">
  <PageHeader
    title="Information"
    context="A self-hosted control room for one owner, connecting scoped work, Copilot runs and reviewable evidence on the source platform."
  />

  <section class="sheet thesis" aria-labelledby="information-thesis">
    <div class="thesis-copy">
      <h2 id="information-thesis">The product is the trail from owner intent to pull-request evidence.</h2>
      <p>
        Software Factory connects GitHub and Azure DevOps repositories, helps draft work, coordinates Copilot runs
        and keeps the owner at consequential decisions. The source platforms remain the home of work items,
        pull requests, reviews and merges.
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
  <InformationReport {selection} onSelectSection={selectSection} onSelectRecord={selectRecord} />
</div>

<style>
  .information-page {
    container-type: inline-size;
    container-name: information;
    display: grid;
    gap: var(--space-4);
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
    font-size: var(--text-figure);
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
    background: var(--action);
    color: var(--surface);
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
    color: color-mix(in srgb, var(--surface) 84%, transparent);
    font-size: var(--text-label);
    font-weight: 600;
    text-align: center;
    transition: background-color var(--motion), color var(--motion);
  }
  .chain-step:hover {
    background: color-mix(in srgb, var(--surface) 14%, transparent);
    color: var(--surface);
  }
  .chain-step:focus-visible {
    outline: 2px solid var(--surface);
    outline-offset: -2px;
    color: var(--surface);
  }
  .chain-step.active {
    background: color-mix(in srgb, var(--surface) 16%, transparent);
    color: var(--surface);
  }
  .chain-index {
    display: grid;
    place-items: center;
    inline-size: 28px;
    block-size: 28px;
    border: 1px solid color-mix(in srgb, var(--surface) 58%, transparent);
    border-radius: 99px;
    font-size: var(--text-label);
    font-weight: 700;
    transition: background-color var(--motion), color var(--motion), border-color var(--motion), transform var(--motion);
  }
  .chain-step:hover .chain-index {
    border-color: var(--surface);
    transform: scale(1.06);
  }
  .chain-step.active .chain-index {
    border-color: var(--surface);
    background: var(--surface);
    color: var(--action);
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
    color: color-mix(in srgb, var(--surface) 50%, transparent);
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
