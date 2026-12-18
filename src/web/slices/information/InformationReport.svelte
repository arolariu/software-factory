<script lang="ts">
  import { onDestroy, onMount, untrack } from 'svelte';
  import CopyButton from '../../shell/ui/CopyButton.svelte';
  import {
    COMPARISON_FIELD_GROUPS,
    DEFAULT_COMPARISON_FIELD_GROUP,
    PRODUCTION_STAGES,
    RECORD_TRANSITION_CLEANUP_MS,
    REDUCED_MOTION_MEDIA_QUERY,
    SCROLL_CUE_THRESHOLD_PX,
  } from './constants.js';
  import {
    informationRecords,
    informationSections,
    type InformationRecord,
    type InformationRecordId,
    type InformationSectionId,
  } from './information-content.js';
  import {
    comparisonFields, informationHref, recordForRuntime,
    recordForStage,
    runtimeForRecord,
    type InformationSelection,
  } from './information-model.js';
  import { runtimeIds, runtimeInformation, type InformationRuntimeId } from './runtime-information.js';

  const {
    selection,
    short = false,
    onSelectSection,
    onSelectRecord,
  }: {
    selection: InformationSelection;
    short?: boolean;
    onSelectSection: (section: InformationSectionId) => void;
    onSelectRecord?: (record: InformationRecordId) => void;
  } = $props();

  const uid = $props.id();
  let fieldGroup = $state<string>(DEFAULT_COMPARISON_FIELD_GROUP);
  const fields = $derived(comparisonFields.filter((field) => fieldGroup === DEFAULT_COMPARISON_FIELD_GROUP || field.group === fieldGroup));
  let renderedSelection = $state<InformationSelection | null>(null);
  let outgoingSelection = $state<InformationSelection | null>(null);
  let transitionCleanupTimer: ReturnType<typeof setTimeout> | undefined;
  let tableWrap = $state<HTMLDivElement | null>(null);
  let tableCanScrollLeft = $state(false);
  let tableCanScrollRight = $state(false);

  const currentSelection = $derived(renderedSelection ?? selection);
  const record = $derived(informationRecords[currentSelection.record]);
  const selectedRuntime = $derived(runtimeForRecord(selection.record));
  const panelId = (section: InformationSectionId) => `${uid}-${section}-panel`;

  const productionStages = PRODUCTION_STAGES;

  function isOpen(section: InformationSectionId): boolean {
    return selection.section === section;
  }

  function updateTableScrollCues(element: HTMLElement): void {
    const maxScroll = element.scrollWidth - element.clientWidth;
    tableCanScrollLeft = element.scrollLeft > SCROLL_CUE_THRESHOLD_PX;
    tableCanScrollRight = maxScroll - element.scrollLeft > SCROLL_CUE_THRESHOLD_PX;
  }

  function handleRowClick(runtime: InformationRuntimeId): void {
    if (!onSelectRecord || window.getSelection()?.toString()) return;
    onSelectRecord(recordForRuntime(runtime));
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

      if (matchMedia(REDUCED_MOTION_MEDIA_QUERY).matches) {
        retireOutgoingRecord();
        renderedSelection = nextSelection;
        return;
      }

      outgoingSelection = renderedSelection;
      renderedSelection = nextSelection;
      clearTimeout(transitionCleanupTimer);
      transitionCleanupTimer = setTimeout(retireOutgoingRecord, RECORD_TRANSITION_CLEANUP_MS);
    });
  });

  function retireOutgoingRecord(): void {
    clearTimeout(transitionCleanupTimer);
    transitionCleanupTimer = undefined;
    outgoingSelection = null;
  }

  onMount(() => {
    const query = matchMedia(REDUCED_MOTION_MEDIA_QUERY);
    const retireForReducedMotion = () => {
      if (query.matches) retireOutgoingRecord();
    };
    retireForReducedMotion();
    query.addEventListener('change', retireForReducedMotion);

    const wrap = tableWrap!;
    updateTableScrollCues(wrap);
    const observer = new ResizeObserver(() => updateTableScrollCues(wrap));
    observer.observe(wrap);

    return () => {
      query.removeEventListener('change', retireForReducedMotion);
      observer.disconnect();
    };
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
    class:short
    class:record-incoming={motion === 'incoming'}
    class:record-outgoing={motion === 'outgoing'}
    data-record={current.id}
    aria-hidden={motion === 'outgoing' ? 'true' : undefined}
    inert={motion === 'outgoing'}
    onanimationend={motion === 'incoming' ? retireOutgoingRecord : undefined}
  >
    <div class="record-copy">
      <h2 id={`${uid}-${section}-${current.id}-heading`} tabindex="-1">{current.title}</h2>
      <p class="record-summary">{current.summary}</p>
      <div class="record-pull">
        <strong>Why this matters</strong>
        <span>{current.evidence[0]}</span>
      </div>
      {#key `${current.id}:${short}`}
        <CopyButton quiet label="Copy link" ariaLabel={`Copy link to ${current.label}`}
          text={() => `${location.origin}${informationHref(current.id, short)}#information-report`} />
      {/key}
    </div>

    {#if !short}
    <div class="record-facts">
      <div class="column-heading">
        <h3>Field notes</h3>
        <span class="chip">{current.label}</span>
      </div>
      <dl class="facts">
        {#each current.fields as field (field.label)}
          <div>
            <dt>{field.label}</dt>
            <dd>{field.value}</dd>
          </div>
        {/each}
      </dl>
    </div>

    <aside class="record-proof" aria-label="Evidence and boundaries">
      <div class="column-heading">
        <h3>Evidence</h3>
        <span class="proof-tag">Read-only</span>
      </div>
      <ul>
        {#each current.evidence as item, index (item)}
          <li>
            <span class="proof-mark" data-numeric aria-hidden="true">{index + 1}</span>
            <span>{item}</span>
          </li>
        {/each}
      </ul>
    </aside>
    {/if}

    <div class="production-chain" aria-label="Production path stages">
      <span class="chain-heading">Production stages</span>
      <div class="chain-track">
        {#each productionStages as stage, index (stage.id)}
          {#if onSelectRecord}
            <button
              type="button"
              class="stage-pill"
              class:on={current.stage === stage.id}
              aria-pressed={current.stage === stage.id}
              aria-label={`Stage ${index + 1}: ${stage.label}`}
              onclick={() => onSelectRecord(recordForStage(stage.id, selectedRuntime))}
            >
              <b data-numeric>{index + 1}</b>
              <span>{stage.label}</span>
            </button>
          {:else}
            <div class="stage-pill" class:on={current.stage === stage.id}>
              <b data-numeric>{index + 1}</b>
              <span>{stage.label}</span>
            </div>
          {/if}
        {/each}
      </div>
    </div>
  </article>
{/snippet}

{#snippet runtimeComparison()}
<section class="runtime-comparison" aria-labelledby={`${uid}-runtime-comparison`}>
  <div class="comparison-heading">
    <h3 id={`${uid}-runtime-comparison`}>Runtime comparison</h3>
    <span>
      All three runtimes support GitHub.com issue runs. Classic Git supports Factory-managed only.
      {#if tableCanScrollLeft || tableCanScrollRight}
        · Scroll table horizontally for all criteria
      {/if}
    </span>
  </div>
  <div class="field-filter" role="group" aria-label="Comparison fields">
    {#each COMPARISON_FIELD_GROUPS as group}
      <button type="button" aria-pressed={group === fieldGroup} onclick={() => {
        fieldGroup = group;
        if (tableWrap) tableWrap.scrollLeft = 0;
      }}>{group}</button>
    {/each}
  </div>
  <div
    class="table-frame"
    data-scroll-left={tableCanScrollLeft ? 'true' : 'false'}
    data-scroll-right={tableCanScrollRight ? 'true' : 'false'}
  >
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div
      class="table-wrap"
      tabindex="0"
      role="region"
      aria-label="Scrollable runtime comparison"
      bind:this={tableWrap}
      onscroll={(event) => updateTableScrollCues(event.currentTarget)}
    >
      <table aria-label="Runtime comparison" style:min-inline-size={`${11 + fields.length * 11}rem`}>
        <colgroup>
          <col class="col-runtime" />
          {#each fields as field (field.key)}<col class={`col-${field.size}`} />{/each}
        </colgroup>
        <thead>
          <tr>
            <th scope="col">Runtime</th>
            {#each fields as field (field.key)}<th scope="col">{field.label}</th>{/each}
          </tr>
        </thead>
        <tbody>
          {#each runtimeIds as id (id)}
            {@const runtime = runtimeInformation[id]}
            <tr
              class:selected={selectedRuntime === id}
              class:interactive={Boolean(onSelectRecord)}
              data-runtime={id}
              data-selected={selectedRuntime === id ? 'true' : 'false'}
              onclick={() => handleRowClick(id)}
            >
              <th scope="row">
                {#if onSelectRecord}
                  <button
                    type="button"
                    class={`runtime-row-trigger runtime-${id}`}
                    aria-pressed={selectedRuntime === id}
                    onclick={(event) => {
                      event.stopPropagation();
                      onSelectRecord(recordForRuntime(id));
                    }}
                  >
                    <span class="runtime-swatch" aria-hidden="true"></span>
                    <span>{runtime.name}</span>
                  </button>
                {:else}
                  <span class={`runtime-row-label runtime-${id}`}>
                    <span class="runtime-swatch" aria-hidden="true"></span>
                    <span>{runtime.name}</span>
                  </span>
                {/if}
              </th>
              {#each fields as field (field.key)}<td>{runtime[field.key]}</td>{/each}
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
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
    grid-template-columns: 28px minmax(0, 1fr) 18px;
    align-items: center;
    gap: var(--space-3);
    min-block-size: 50px;
    padding: 8px var(--space-4);
    border: 0;
    border-block-start: 2px solid transparent;
    border-inline-end: 1px solid var(--line);
    border-radius: 0;
    background: transparent;
    color: var(--muted);
    text-align: start;
    transition: background-color var(--motion), color var(--motion), border-color var(--motion);
  }
  .report-headers button:last-child { border-inline-end: 0; }
  .report-headers button:hover { background: var(--selection); color: var(--ink); }
  .report-headers button:focus-visible { outline-offset: -2px; }
  .report-headers button.open {
    background: var(--surface);
    color: var(--action-hover);
    border-block-start-color: var(--action);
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
  .open .section-index { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .section-copy { min-inline-size: 0; }
  .section-copy strong { display: block; color: var(--ink); font-size: var(--text-label); line-height: 1.3; }
  .open .section-copy strong { color: var(--action-hover); }
  .section-copy > span { display: block; margin-block-start: 1px; color: var(--muted); font-size: var(--text-label); font-weight: 400; line-height: 1.35; }
  .section-mark { justify-self: end; font-size: var(--text-section); line-height: 1; }
  .report-panel { display: grid; }
  .report-panel[hidden] { display: none; }
  .report-record.short { grid-template-columns: minmax(0, 1fr); }
  .short .record-copy { min-block-size: auto; border: 0; }
  .field-filter { display: flex; flex-wrap: wrap; gap: var(--space-2); padding: 0 var(--space-4) var(--space-3); }
  .field-filter button { font-size: var(--text-label); border-color: var(--line); }
  .field-filter [aria-pressed='true'] { background: var(--selection); color: var(--action-hover); border-color: var(--action); }
  .report-record {
    grid-area: 1 / 1;
    display: grid;
    grid-template-columns: minmax(0, 1.05fr) minmax(0, 1.15fr) minmax(220px, .72fr);
    grid-template-rows: 1fr auto;
    background: var(--surface);
  }
  .record-incoming { animation: sf-record-reveal 240ms cubic-bezier(.16, 1, .3, 1) both; }
  .record-outgoing { pointer-events: none; }
  @keyframes sf-record-reveal {
    from { opacity: 1; clip-path: inset(0 0 100% 0); }
    to { opacity: 1; clip-path: inset(0); }
  }
  .record-copy, .record-facts, .record-proof {
    min-inline-size: 0;
    min-block-size: 272px;
    padding: var(--space-5);
  }
  .record-copy, .record-facts { border-inline-end: 1px solid var(--line); }
  .record-facts { background: color-mix(in srgb, var(--surface) 72%, var(--rail)); }
  .record-proof { background: var(--canvas); }
  h2 {
    margin: 0 0 var(--space-3);
    font-size: var(--text-title);
    line-height: 1.18;
    letter-spacing: -.025em;
    text-wrap: balance;
  }
  .record-summary { margin: 0; color: var(--muted); font-size: var(--text-body); line-height: 1.52; }
  .record-pull {
    margin-block-start: var(--space-4);
    padding: var(--space-3) var(--space-4);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--rail);
  }
  .record-pull strong { display: block; margin-block-end: 3px; color: var(--ink); font-size: var(--text-label); }
  .record-pull span { color: var(--muted); font-size: var(--text-label); line-height: 1.45; }
  .column-heading {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
    margin-block-end: var(--space-3);
  }
  .column-heading h3 { margin: 0; font-size: var(--text-label); font-weight: 700; color: var(--ink); }
  .facts { margin: 0; border-block: 1px solid var(--line); }
  .facts > div {
    display: grid;
    grid-template-columns: minmax(6.8rem, .38fr) minmax(0, 1fr);
    gap: var(--space-3);
    padding: 7px 0;
    border-block-start: 1px solid var(--line);
  }
  .facts > div:first-child { border-block-start: 0; }
  dt { color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  dd { margin: 0; color: var(--ink); font-size: var(--text-label); line-height: 1.45; }
  .record-proof ul { display: grid; gap: var(--space-3); margin: 0; padding: 0; list-style: none; }
  .record-proof li {
    display: grid;
    grid-template-columns: 18px minmax(0, 1fr);
    align-items: start;
    gap: var(--space-3);
    padding-block-end: var(--space-3);
    border-block-end: 1px solid var(--line);
    color: var(--muted);
    font-size: var(--text-label);
    line-height: 1.45;
  }
  .record-proof li:last-child { padding-block-end: 0; border-block-end: 0; }
  .proof-mark {
    display: grid;
    place-items: center;
    margin-block-start: 1px;
    inline-size: 18px;
    block-size: 18px;
    border: 1px solid color-mix(in srgb, var(--action) 50%, var(--line));
    border-radius: 99px;
    background: var(--surface);
    color: var(--action-hover);
    font-size: var(--text-label);
    font-weight: 700;
  }
  .proof-tag {
    display: inline-flex;
    align-items: center;
    padding: 1px 7px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 600;
  }
  .production-chain {
    grid-column: 1 / -1;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-3) var(--space-4);
    padding: var(--space-3) var(--space-5);
    border-block-start: 1px solid var(--line);
    background: var(--rail);
  }
  .chain-heading {
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 650;
    letter-spacing: .03em;
    text-transform: uppercase;
    white-space: nowrap;
  }
  .chain-track {
    display: grid;
    grid-template-columns: repeat(5, minmax(0, 1fr));
    flex: 1 1 480px;
    gap: var(--space-2);
  }
  .stage-pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: var(--space-2);
    min-block-size: 32px;
    padding: var(--space-1) var(--space-3);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 600;
    white-space: nowrap;
    transition: background-color var(--motion), border-color var(--motion), color var(--motion);
  }
  button.stage-pill:hover {
    border-color: color-mix(in srgb, var(--action) 50%, var(--line));
    background: var(--quiet);
    color: var(--ink);
  }
  .stage-pill.on {
    border-color: var(--action);
    background: var(--selection);
    color: var(--action-hover);
  }
  .stage-pill b {
    display: grid;
    place-items: center;
    inline-size: 18px;
    block-size: 18px;
    border-radius: 99px;
    background: var(--quiet);
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 700;
  }
  .stage-pill.on b {
    background: var(--action);
    color: var(--surface);
  }
  .runtime-comparison {
    grid-column: 1 / -1;
    padding: var(--space-5);
    border-block-start: 1px solid var(--line);
    background: var(--surface);
  }
  .comparison-heading {
    display: flex;
    flex-wrap: wrap;
    align-items: baseline;
    justify-content: space-between;
    gap: var(--space-2) var(--space-4);
    margin-block-end: var(--space-3);
  }
  .comparison-heading h3 { margin: 0; font-size: var(--text-section); }
  .comparison-heading span { color: var(--muted); font-size: var(--text-label); }
  .table-frame {
    position: relative;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    overflow: hidden;
  }
  .table-frame::before,
  .table-frame::after {
    content: '';
    position: absolute;
    z-index: 3;
    inset-block: 0;
    inline-size: 24px;
    pointer-events: none;
    opacity: 0;
    transition: opacity var(--motion);
  }
  .table-frame::before {
    inset-inline-start: 10.5rem;
    background: linear-gradient(to right, color-mix(in srgb, var(--ink) 8%, transparent), transparent);
  }
  .table-frame::after {
    inset-inline-end: 0;
    background: linear-gradient(to left, color-mix(in srgb, var(--ink) 10%, transparent), transparent);
  }
  .table-frame[data-scroll-left='true']::before { opacity: 1; }
  .table-frame[data-scroll-right='true']::after { opacity: 1; }
  .table-wrap { max-inline-size: 100%; overflow-x: auto; }
  .table-wrap:focus-visible { outline-offset: -3px; }
  table {
    inline-size: 100%;
    table-layout: fixed;
    border-collapse: separate;
    border-spacing: 0;
    text-align: start;
  }
  .col-runtime { inline-size: 10.5rem; }
  .col-compact { inline-size: 9.75rem; }
  .col-medium { inline-size: 11.5rem; }
  .col-wide { inline-size: 12.75rem; }
  th, td {
    padding: 10px 12px;
    border-block-start: 1px solid var(--line);
    vertical-align: top;
    font-size: var(--text-label);
    line-height: 1.48;
  }
  thead th {
    border-block-start: 0;
    background: var(--canvas);
    color: var(--muted);
    font-size: var(--text-label);
    font-weight: 650;
  }
  thead th:first-child,
  tbody th {
    position: sticky;
    inset-inline-start: 0;
    z-index: 2;
    inline-size: 10.5rem;
    min-inline-size: 10.5rem;
    box-shadow: 1px 0 0 var(--line);
  }
  thead th:first-child { z-index: 3; }
  tbody th { background: var(--surface); color: var(--ink); font-weight: 650; }
  tbody td { background: var(--surface); color: var(--ink); }
  tbody tr.interactive { cursor: pointer; }
  tbody tr.interactive:hover th,
  tbody tr.interactive:hover td { background: var(--quiet); }
  tbody tr.selected th,
  tbody tr.selected td { background: var(--selection); }
  .runtime-row-trigger,
  .runtime-row-label {
    display: inline-flex;
    align-items: flex-start;
    gap: var(--space-2);
    inline-size: 100%;
    text-align: start;
  }
  .runtime-row-trigger {
    min-height: 0;
    padding: 3px var(--space-2);
    margin: -3px calc(var(--space-2) * -1);
    border: 0;
    border-radius: var(--radius);
    background: transparent;
    color: var(--ink);
    font-weight: 650;
  }
  .runtime-row-trigger:hover { background: transparent; color: var(--action-hover); }
  tbody tr.selected .runtime-row-trigger { color: var(--action-hover); }
  .runtime-swatch {
    flex: none;
    margin-block-start: 5px;
    inline-size: 8px;
    block-size: 8px;
    border-radius: 99px;
    background: var(--action);
  }
  .runtime-factory .runtime-swatch { background: var(--chart-3); }
  .runtime-byoc .runtime-swatch { background: var(--blue-mark); }

  @container information (max-width: 960px) {
    .report-record {
      grid-template-columns: minmax(0, 1fr) minmax(0, 1fr);
      grid-template-rows: auto auto auto;
    }
    .record-copy, .record-facts { min-block-size: 274px; }
    .record-facts { border-inline-end: 0; }
    .record-proof {
      grid-column: 1 / -1;
      min-block-size: 118px;
      border-block-start: 1px solid var(--line);
    }
    .record-proof ul { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .record-proof li { padding-block-end: var(--space-2); }
    .record-proof li:nth-last-child(-n+2) { padding-block-end: 0; border-block-end: 0; }
    .runtime-comparison { padding: var(--space-4); }
  }
  @container information (max-width: 640px) {
    .report-headers { grid-template-columns: 1fr; }
    .report-headers button {
      border-inline-end: 0;
      border-block-start: 0;
      border-inline-start: 3px solid transparent;
      border-block-end: 1px solid var(--line);
    }
    .report-headers button:last-child { border-block-end: 0; }
    .report-headers button.open { border-inline-start-color: var(--action); }
    .report-record { grid-template-columns: 1fr; }
    .record-copy, .record-facts, .record-proof { min-block-size: 0; padding: var(--space-4); }
    .record-copy, .record-facts { border-inline-end: 0; border-block-end: 1px solid var(--line); }
    .record-proof { grid-column: auto; border-block-start: 0; }
    .record-proof ul { grid-template-columns: 1fr; }
    .record-proof li:nth-last-child(2) { padding-block-end: var(--space-3); border-block-end: 1px solid var(--line); }
    .production-chain { padding: var(--space-3) var(--space-4); }
    .chain-track { grid-template-columns: repeat(auto-fit, minmax(92px, 1fr)); }
    .comparison-heading { align-items: flex-start; flex-direction: column; gap: 2px; }
  }
  @media (max-width: 767.98px) {
    .report-headers { grid-template-columns: 1fr; }
    .report-headers button {
      border-inline-end: 0;
      border-block-start: 0;
      border-inline-start: 3px solid transparent;
      border-block-end: 1px solid var(--line);
    }
    .report-headers button:last-child { border-block-end: 0; }
    .report-headers button.open { border-inline-start-color: var(--action); }
    .report-record { grid-template-columns: 1fr; }
    .record-copy, .record-facts, .record-proof { min-block-size: 0; }
    .record-copy, .record-facts { border-inline-end: 0; border-block-end: 1px solid var(--line); }
    .record-proof { grid-column: auto; border-block-start: 0; }
    .record-proof ul { grid-template-columns: 1fr; }
    .comparison-heading { align-items: flex-start; flex-direction: column; gap: 2px; }
  }
  @media (prefers-reduced-motion: reduce) {
    .record-incoming { animation: none; }
    .report-headers button, .stage-pill, .table-frame::before, .table-frame::after { transition: none; }
  }
</style>
