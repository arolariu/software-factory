<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import {
    informationRecords,
    informationSections,
    type InformationRecord,
    type InformationSectionId,
  } from './information-content.js';
  import type { InformationSelection } from './information-model.js';
  import { runtimeInformation } from './runtime-information.js';

  const {
    selection,
    onSelectSection,
  }: {
    selection: InformationSelection;
    onSelectSection: (section: InformationSectionId) => void;
  } = $props();

  const uid = $props.id();
  let renderedSelection = $state<InformationSelection | null>(null);
  let outgoingSelection = $state<InformationSelection | null>(null);
  let transitionCleanupTimer: ReturnType<typeof setTimeout> | undefined;
  const currentSelection = $derived(renderedSelection ?? selection);
  const record = $derived(informationRecords[currentSelection.record]);
  const panelId = (section: InformationSectionId) => `${uid}-${section}-panel`;

  function isOpen(section: InformationSectionId): boolean {
    return selection.section === section;
  }

  $effect(() => {
    const nextSelection = { section: selection.section, record: selection.record };
    untrack(() => {
      if (renderedSelection === null) {
        renderedSelection = nextSelection;
        return;
      }
      if (
        renderedSelection.section === nextSelection.section
        && renderedSelection.record === nextSelection.record
      ) return;

      if (matchMedia('(prefers-reduced-motion: reduce)').matches) {
        retireOutgoingRecord();
        renderedSelection = nextSelection;
        return;
      }

      outgoingSelection = renderedSelection;
      renderedSelection = nextSelection;
      clearTimeout(transitionCleanupTimer);
      transitionCleanupTimer = setTimeout(retireOutgoingRecord, 2_000);
    });
  });

  function retireOutgoingRecord(): void {
    clearTimeout(transitionCleanupTimer);
    transitionCleanupTimer = undefined;
    outgoingSelection = null;
  }

  onMount(() => {
    const query = matchMedia('(prefers-reduced-motion: reduce)');
    const retireForReducedMotion = () => {
      if (query.matches) retireOutgoingRecord();
    };
    retireForReducedMotion();
    query.addEventListener('change', retireForReducedMotion);
    return () => query.removeEventListener('change', retireForReducedMotion);
  });

  onDestroy(() => clearTimeout(transitionCleanupTimer));
</script>

<section id="information-report" class="sheet report" aria-label="Software Factory Information report">
  <div class="report-headers" aria-label="Information sections">
    {#each informationSections as section, index (section.id)}
      <button
        type="button"
        class:open={isOpen(section.id)}
        aria-label={section.label}
        aria-expanded={isOpen(section.id)}
        aria-controls={panelId(section.id)}
        onclick={() => onSelectSection(section.id)}
      >
        <span class="section-index" data-numeric>{index + 1}</span>
        <span class="section-copy">
          <strong>{section.label}</strong>
          <span>{section.context}</span>
        </span>
        <span class="section-mark" aria-hidden="true">{isOpen(section.id) ? '−' : '+'}</span>
      </button>
    {/each}
  </div>

  <div class="report-panels">
    {#each informationSections as section (section.id)}
      {#if section.id !== selection.section}
        <section
          id={panelId(section.id)}
          class="report-panel"
          data-report-panel
          data-open="false"
          hidden
        ></section>
      {/if}
    {/each}
    <section
      id={panelId(selection.section)}
      class="report-panel"
      data-report-panel
      data-open="true"
      aria-labelledby={`${uid}-${currentSelection.section}-${record.id}-heading`}
    >
      {#if outgoingSelection}
        {@render report(
          outgoingSelection.section,
          informationRecords[outgoingSelection.record],
          'outgoing',
        )}
      {/if}
      {@render report(currentSelection.section, record, outgoingSelection ? 'incoming' : 'static')}
    </section>
  </div>
  {@render runtimeComparison()}
</section>

{#snippet report(
  section: InformationSectionId,
  current: InformationRecord,
  motion: 'incoming' | 'outgoing' | 'static',
)}
    <article
      class="report-record"
      class:record-incoming={motion === 'incoming'}
      class:record-outgoing={motion === 'outgoing'}
      data-record={current.id}
      aria-hidden={motion === 'outgoing' ? 'true' : undefined}
      inert={motion === 'outgoing'}
      onanimationend={motion === 'incoming' ? retireOutgoingRecord : undefined}
    >
      <div class="record-copy">
        <span class="record-label">{current.label}</span>
        <h2 id={`${uid}-${section}-${current.id}-heading`}>{current.title}</h2>
        <p class="record-summary">{current.summary}</p>
        <div class="record-pull">
          <strong>Why this matters</strong>
          <span>{current.evidence[0]}</span>
        </div>
      </div>

      <div class="record-facts">
        <div class="column-heading">
          <h3>Field notes</h3>
          <span>Selected record</span>
        </div>
        <dl class="facts">
          {#each current.fields as field (field.label)}
            <div>
              <dt>{field.label}</dt>
              <dd>{field.value}</dd>
            </div>
          {/each}
        </dl>
        <div class="production-chain" aria-label="Production path stages">
          <div class:on={current.stage === 'scope'}><b>1</b><span>Scope</span></div>
          <div class:on={current.stage === 'plan'}><b>2</b><span>Plan</span></div>
          <div class:on={current.stage === 'implement'}><b>3</b><span>Implement</span></div>
          <div class:on={current.stage === 'review'}><b>4</b><span>Review</span></div>
          <div class:on={current.stage === 'deliver'}><b>5</b><span>Deliver</span></div>
        </div>
      </div>

      <aside class="record-proof" aria-label="Evidence and boundaries">
        <div class="column-heading"><h3>Evidence</h3></div>
        <ul>
          {#each current.evidence as item, index (item)}
            <li>
              <span class="proof-mark" aria-hidden="true">{index + 1}</span>
              <span>{item}</span>
            </li>
          {/each}
        </ul>
        <span class="proof-tag">Read-only disclosure</span>
      </aside>

    </article>
{/snippet}

{#snippet runtimeComparison()}
<section class="runtime-comparison" aria-labelledby={`${uid}-runtime-comparison`}>
  <div class="comparison-heading">
    <h3 id={`${uid}-runtime-comparison`}>Runtime comparison</h3>
    <span>Original issue #44 facts, plus current runtime behavior</span>
  </div>
  <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
  <div class="table-wrap" tabindex="0" role="region" aria-label="Scrollable runtime comparison">
    <table aria-label="Runtime comparison">
      <thead>
        <tr>
          <th scope="col">Runtime</th>
          <th scope="col">Repository support</th>
          <th scope="col">Recommended task size</th>
          <th scope="col">Session creation</th>
          <th scope="col">Compute location</th>
          <th scope="col">Communication</th>
          <th scope="col">Session shape</th>
          <th scope="col">Plan</th>
          <th scope="col">Review</th>
          <th scope="col">Customizations</th>
          <th scope="col">Pull-request output</th>
        </tr>
      </thead>
      <tbody>
        {#each runtimeInformation as runtime (runtime.id)}
          <tr>
            <th scope="row">{runtime.name}</th>
            <td>{runtime.repositorySupport}</td>
            <td>{runtime.recommendedUse}</td>
            <td>{runtime.sessionCreation}</td>
            <td>{runtime.computeLocation}</td>
            <td>{runtime.communication}</td>
            <td>{runtime.sessionModel}</td>
            <td>{runtime.plan}</td>
            <td>{runtime.review}</td>
            <td>{runtime.customizations}</td>
            <td>{runtime.pullRequestOutput}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
</section>
{/snippet}

<style>
  .report { overflow: hidden; }
  .report-headers {
    display: grid;
    grid-template-columns: repeat(3, minmax(0, 1fr));
    background: var(--rail);
    border-block-end: 1px solid var(--line);
  }
  .report-headers button {
    display: grid;
    grid-template-columns: 28px 1fr 20px;
    align-items: center;
    gap: var(--space-3);
    min-block-size: 48px;
    padding: 7px var(--space-4);
    border: 0;
    border-inline-end: 1px solid var(--line);
    border-radius: 0;
    background: transparent;
    color: var(--muted);
    text-align: start;
  }
  .report-headers button:last-child { border-inline-end: 0; }
  .report-headers button:hover { background: var(--selection); }
  .report-headers button.open {
    background: var(--surface);
    color: var(--action-hover);
    border-block-start: 2px solid var(--action);
  }
  .section-index {
    display: grid;
    place-items: center;
    inline-size: 27px;
    block-size: 27px;
    border: 1px solid var(--stroke);
    border-radius: 99px;
    font-size: var(--text-label);
    font-weight: 700;
  }
  .open .section-index { border-color: var(--action); background: var(--selection); }
  .section-copy { min-inline-size: 0; }
  .section-copy strong { display: block; font-size: var(--text-label); }
  .section-copy > span { display: block; margin-block-start: 1px; color: var(--muted); font-size: var(--text-label); font-weight: 400; }
  .section-mark { justify-self: end; font-size: var(--text-section); }
  .report-panel { display: grid; }
  .report-panel[hidden] { display: none; }
  .report-record {
    grid-area: 1 / 1;
    display: grid;
    grid-template-columns: minmax(0, 1.08fr) minmax(0, 1fr) minmax(190px, .58fr);
    background: var(--surface);
  }
  .record-incoming { animation: sf-record-reveal 240ms cubic-bezier(.16, 1, .3, 1) both; }
  .record-outgoing { pointer-events: none; }
  @keyframes sf-record-reveal {
    from { opacity: 1; clip-path: inset(0 0 100% 0); }
    to { opacity: 1; clip-path: inset(0); }
  }
  .record-copy, .record-facts, .record-proof { min-inline-size: 0; padding: var(--space-5); }
  .record-copy, .record-facts { min-block-size: 432px; }
  .record-proof { min-block-size: 260px; }
  .record-copy, .record-facts { border-inline-end: 1px solid var(--line); }
  .record-facts { background: color-mix(in srgb, var(--surface) 72%, var(--rail)); }
  .record-proof { background: var(--canvas); }
  .record-label {
    display: block;
    margin-block-end: var(--space-1);
    color: var(--action-hover);
    font-size: var(--text-label);
    font-weight: 750;
    letter-spacing: .04em;
    text-transform: uppercase;
  }
  h2 { margin: 0 0 var(--space-2); font-size: var(--text-title); line-height: 1.15; letter-spacing: -.025em; }
  .record-summary { margin: 0; color: var(--muted); line-height: 1.5; }
  .record-pull {
    margin-block-start: var(--space-4);
    padding: 10px var(--space-4);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--rail);
  }
  .record-pull strong { display: block; margin-block-end: 3px; font-size: var(--text-label); }
  .record-pull span { color: var(--muted); font-size: var(--text-label); line-height: 1.4; }
  .column-heading { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-3); margin-block-end: var(--space-3); }
  .column-heading h3 { margin: 0; font-size: var(--text-label); }
  .column-heading span { color: var(--muted); font-size: var(--text-label); }
  .facts { margin: 0; border-block: 1px solid var(--line); }
  .facts > div {
    display: grid;
    grid-template-columns: minmax(7rem, .42fr) minmax(0, 1fr);
    gap: var(--space-3);
    padding: 7px 0;
    border-block-start: 1px solid var(--line);
  }
  .facts > div:first-child { border-block-start: 0; }
  dt { color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  dd { margin: 0; font-size: var(--text-label); line-height: 1.4; }
  .production-chain { display: grid; grid-template-columns: repeat(5, minmax(0, 1fr)); gap: var(--space-1); margin-block-start: var(--space-4); }
  .production-chain div {
    display: grid;
    place-items: center;
    gap: 1px;
    min-block-size: 43px;
    padding: var(--space-1);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--muted);
    text-align: center;
  }
  .production-chain div.on { border-color: color-mix(in srgb, var(--action) 55%, var(--line)); background: var(--selection); color: var(--action-hover); }
  .production-chain b { font-size: var(--text-label); font-variant-numeric: tabular-nums; }
  .production-chain span { font-size: var(--text-label); }
  .record-proof ul { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
  .record-proof li {
    display: grid;
    grid-template-columns: 18px minmax(0, 1fr);
    gap: var(--space-3);
    padding-block-end: var(--space-3);
    border-block-end: 1px solid var(--line);
    color: var(--muted);
    font-size: var(--text-label);
    line-height: 1.4;
  }
  .record-proof li:last-child { border-block-end: 0; }
  .proof-mark {
    display: grid;
    place-items: center;
    inline-size: 18px;
    block-size: 18px;
    border: 1px solid color-mix(in srgb, var(--action) 55%, var(--line));
    border-radius: 99px;
    color: var(--action-hover);
    font-size: var(--text-label);
    font-weight: 700;
  }
  .proof-tag {
    display: inline-flex;
    margin-block-start: var(--space-3);
    padding: 2px 7px;
    border: 1px solid color-mix(in srgb, var(--action) 35%, var(--line));
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--action-hover);
    font-size: var(--text-label);
    font-weight: 650;
  }
  .runtime-comparison {
    grid-column: 1 / -1;
    padding: var(--space-5);
    border-block-start: 1px solid var(--line);
    background: var(--surface);
  }
  .comparison-heading { display: flex; align-items: baseline; justify-content: space-between; gap: var(--space-4); margin-block-end: var(--space-3); }
  .comparison-heading h3 { margin: 0; font-size: var(--text-section); }
  .comparison-heading span { color: var(--muted); font-size: var(--text-label); }
  .table-wrap { max-inline-size: 100%; overflow-x: auto; }
  table { inline-size: 100%; min-inline-size: 76rem; border-collapse: collapse; text-align: start; }
  th, td { padding: 7px 9px; border-block-start: 1px solid var(--line); vertical-align: top; font-size: var(--text-label); line-height: 1.4; }
  thead th { border-block-start: 0; background: var(--canvas); color: var(--muted); font-size: var(--text-label); }
  tbody th { min-inline-size: 10rem; color: var(--ink); }
  @media (max-width: 930px) {
    .report-record { grid-template-columns: minmax(0, 1fr) minmax(0, 1fr); }
    .record-proof { grid-column: 1 / -1; border-block-start: 1px solid var(--line); }
    .record-proof ul { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .runtime-comparison { padding: var(--space-4); }
  }
  @media (max-width: 767.98px) {
    .report-headers { grid-template-columns: 1fr; }
    .report-headers button { border-inline-end: 0; border-block-end: 1px solid var(--line); }
    .report-record { grid-template-columns: 1fr; }
    .record-copy, .record-facts { border-inline-end: 0; border-block-end: 1px solid var(--line); }
    .record-proof { grid-column: auto; }
    .record-proof ul { grid-template-columns: 1fr; }
    .comparison-heading { align-items: flex-start; flex-direction: column; gap: 2px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .record-incoming { animation: none; }
  }
</style>
