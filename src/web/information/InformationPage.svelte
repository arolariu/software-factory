<script lang="ts">
  import { onMount } from 'svelte';
  import PageHeader from '../shell/PageHeader.svelte';
  import InformationReport from './InformationReport.svelte';
  import RuntimeSwitchyard from './RuntimeSwitchyard.svelte';
  import type { InformationRecordId, InformationSectionId } from './information-content.js';
  import { defaultRecordForSection, selectionForRecord } from './information-model.js';

  let selectedRecord = $state<InformationRecordId>('runtime-contract');
  const selection = $derived(selectionForRecord(selectedRecord));
  const evidenceChain = [
    'Intent',
    'Route',
    'Work',
    'Review',
    'Proof',
  ] as const;

  function selectRecord(record: InformationRecordId): void {
    selectedRecord = record;
  }

  function selectSection(section: InformationSectionId): void {
    selectedRecord = defaultRecordForSection(section);
  }

  onMount(() => {
    const anchor = location.hash.slice(1);
    if (anchor !== 'runtime-switchyard' && anchor !== 'information-report') return;
    document.getElementById(anchor)?.scrollIntoView({ block: 'start' });
  });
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
      {#each evidenceChain as step, index (step)}
        <li>
          <span class="chain-index" data-numeric>{index + 1}</span>
          <span>{step}</span>
        </li>
      {/each}
    </ol>
  </section>

  <RuntimeSwitchyard {selectedRecord} onSelect={selectRecord} />
  <InformationReport {selection} onSelectSection={selectSection} />
</div>

<style>
  .information-page { display: grid; gap: var(--space-4); overflow-anchor: none; }
  .thesis {
    display: grid;
    grid-template-columns: minmax(0, 1.2fr) minmax(330px, .8fr);
    min-inline-size: 0;
    overflow: hidden;
  }
  .thesis-copy { padding: var(--space-5) 20px; }
  h2 {
    max-inline-size: 720px;
    margin: 0 0 var(--space-2);
    font-size: var(--text-figure);
    line-height: 1.08;
    letter-spacing: -.035em;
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
    align-content: center;
    gap: var(--space-2);
    margin: 0;
    padding: var(--space-4);
    border-inline-start: 1px solid color-mix(in srgb, var(--surface) 28%, transparent);
    background: var(--action);
    color: var(--surface);
    list-style: none;
  }
  .evidence-chain li {
    position: relative;
    display: grid;
    justify-items: center;
    gap: var(--space-2);
    color: var(--surface);
    font-size: var(--text-label);
    text-align: center;
  }
  .evidence-chain li:not(:last-child)::after {
    content: '';
    position: absolute;
    inset: 15px -7px auto auto;
    inline-size: 7px;
    block-size: 7px;
    border-block-start: 1px solid color-mix(in srgb, var(--surface) 52%, transparent);
    border-inline-end: 1px solid color-mix(in srgb, var(--surface) 52%, transparent);
    transform: rotate(45deg);
  }
  .chain-index {
    display: grid;
    place-items: center;
    inline-size: 29px;
    block-size: 29px;
    border: 1px solid color-mix(in srgb, var(--surface) 55%, transparent);
    border-radius: 99px;
    font-size: var(--text-label);
    font-weight: 700;
  }
  @media (max-width: 950px) {
    .thesis { grid-template-columns: 1fr; }
    .evidence-chain { border-inline-start: 0; border-block-start: 1px solid color-mix(in srgb, var(--surface) 28%, transparent); }
  }
  @media (max-width: 520px) {
    .thesis-copy { padding: var(--space-4); }
    h2 { font-size: var(--text-title); }
    .evidence-chain {
      grid-template-columns: repeat(5, minmax(58px, 1fr));
      overflow-x: auto;
      padding-inline: var(--space-3);
    }
  }
</style>
