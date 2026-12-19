<script lang="ts">
  import { marked } from 'marked';
  import type {
    SkillDetail,
    SkillFile,
    SkillVersionFiles,
    SkillVersionSummary,
  } from '../../../../shared/slices/skills/schemas.js';
  import { sanitizeHtml } from '../../../shell/ui/markdown.js';
  import DocumentOutline from '../../../shell/ui/DocumentOutline.svelte';
  import { hiddenCharactersLabel } from '../api.js';
  import { SKILL_INSPECTION_CHECKS } from '../constants.js';
  import {
    formatBytes,
    localPath,
    shortHash,
    skillBudgetLimits,
    type BundleSummary,
    type MarkdownAnatomy,
  } from '../infographic.js';
  import type { InspectionResult } from '../inspection.js';
  import SkillVersionDiff from './SkillVersionDiff.svelte';

  type Props =
    | {
        mode?: 'plate';
        uid: string;
        detail: SkillDetail;
        version: SkillVersionFiles;
        shownSummary?: SkillVersionSummary | undefined;
        bundle: BundleSummary;
        anatomy: MarkdownAnatomy;
        hiddenCount: number;
        comparison?: { before: SkillVersionFiles; after: SkillVersionFiles } | undefined;
        busy: boolean;
        onOpenFile: (path: string) => void;
        onCompareCurrent: () => void;
        onHideComparison: () => void;
      }
    | {
        mode: 'inspection';
        uid: string;
        versionNumber: number;
        isDraft: boolean;
        workingFiles: SkillFile[];
      };

  const props: Props = $props();

  const meterBlocks = Array.from({ length: skillBudgetLimits.meterSegments }, (_, index) => index);
  let inspection = $state<InspectionResult[]>([]);
  let inspectionState = $state<'running' | 'complete' | 'failed'>('running');
  let inspectionRevision = $state(0);
  let playbookBody = $state<HTMLDivElement>();

  $effect(() => {
    if (props.mode !== 'inspection') return;
    void inspectionRevision;
    const files = $state.snapshot(props.workingFiles);
    const controller = new AbortController();
    const { signal } = controller;
    inspection = [];
    inspectionState = 'running';
    void import('../inspection.js')
      .then(async ({ inspectBundle }) => {
        if (signal.aborted) return;
        await inspectBundle(files, signal, (result) => {
          if (!signal.aborted) inspection.push(result);
        });
        if (!signal.aborted) inspectionState = 'complete';
      })
      .catch(() => {
        if (!signal.aborted) inspectionState = 'failed';
      });
    return () => controller.abort();
  });

  function playbook(node: HTMLElement, params: { version: SkillVersionFiles; onOpenFile: (path: string) => void }) {
    const tokens = marked.lexer(params.version.body);
    const links: string[] = [];
    marked.walkTokens(tokens, (token) => {
      if (token.type !== 'link') return;
      const target = localPath('SKILL.md', token.href);
      if (target && params.version.files.some((file) => file.path === target)) {
        token.title = `bundle:${links.push(target) - 1}`;
      }
    });
    node.innerHTML = sanitizeHtml(marked.parser(tokens));
    for (const link of node.querySelectorAll<HTMLAnchorElement>('a[title^="bundle:"]:not([href])')) {
      const path = links[Number(link.title.slice(7))];
      if (path) {
        const button = document.createElement('button');
        button.type = 'button';
        button.className = 'quiet-action';
        button.title = path;
        button.textContent = link.textContent || path;
        button.onclick = () => params.onOpenFile(path);
        link.replaceWith(button);
      }
    }
  }
</script>

{#if props.mode === 'inspection'}
  <div class="layer-panel" role="tabpanel" id={`${props.uid}-panel-inspection`} aria-labelledby={`${props.uid}-tab-inspection`}>
    <div class="section-line">
      <h3>{props.isDraft ? 'Draft' : `Version ${props.versionNumber}`} inspection</h3>
      <button type="button" disabled={inspectionState === 'running'} onclick={() => { inspectionRevision++; }}>Inspect again</button>
    </div>
    <p class="muted">Local checks only. The server validates the bundle on save. Scripts never run here.</p>
    {#each SKILL_INSPECTION_CHECKS as check}
      {@const result = inspection.find((item) => item.check === check)}
      <div class="check" class:pending={!result && inspectionState === 'running'}>
        <strong>{check}</strong>
        {#if result}
          <span data-state={result.state}>{result.state}</span>
          <span>{result.summary} {result.paths.join(', ')}</span>
        {:else}<span>{inspectionState === 'running' ? 'Checking…' : 'Not checked'}</span>{/if}
      </div>
    {/each}
    {#if inspectionState === 'failed'}<p role="alert">Inspection unavailable. Retry or check the bundle on save.</p>
    {:else if inspectionState === 'complete'}<p role="status">Inspection complete</p>{/if}
  </div>
{:else}
  {@const { uid, detail, version, shownSummary, bundle, anatomy, hiddenCount, comparison, busy, onOpenFile, onCompareCurrent, onHideComparison } = props}
<div class="plate-body" role="tabpanel" id={`${uid}-panel-plate`} aria-labelledby={`${uid}-tab-plate`}>
  <div class="doc-col">
    {#if version.frontmatter}
    <div class="yaml-card">
      <div class="yaml-bar">
        <h3>Frontmatter</h3>
        <span class="yaml-badge" data-numeric>{`YAML · v${version.version}`}</span>
      </div>
      <dl class="frontmatter">
        <dt>Name</dt><dd class="mono-val">{version.frontmatter.name}</dd>
        <dt>Description</dt><dd>{version.frontmatter.description}</dd>
        {#if version.frontmatter.license !== undefined}<dt>License</dt><dd>{version.frontmatter.license}</dd>{/if}
        {#if version.frontmatter.compatibility !== undefined}<dt>Compatibility</dt><dd>{version.frontmatter.compatibility}</dd>{/if}
        {#each Object.entries(version.frontmatter.metadata ?? {}) as [key, value] (key)}<dt>{`Metadata: ${key}`}</dt><dd>{value}</dd>{/each}
        {#if version.frontmatter.allowedTools !== undefined}
          <dt>Allowed tools</dt>
          <dd class="mono-val">{version.frontmatter.allowedTools}<span class="muted advisory-note">Advisory: only a role's BYOC loadout grants tools.</span></dd>
        {/if}
      </dl>
    </div>
    {/if}

    <div class="playbook-section">
      <div class="section-line">
        <h3>SKILL.md</h3>
        <span class="muted" data-numeric>{formatBytes(bundle.skillMdBytes)}</span>
      </div>
      <DocumentOutline markdown={version.body} container={playbookBody ?? null} />
      <div class="callout-grid">
        {#key version}<div class="skill-body" bind:this={playbookBody} use:playbook={{ version, onOpenFile }}></div>{/key}
        <aside class="callouts" aria-label="Playbook anatomy notes">
          {#each anatomy.callouts as note (note.figure)}
            <div class="callout-note">
              <strong class="callout-head"><span class="callout-fig">{note.figure}</span>{` · ${note.title}`}</strong>
              <p>{note.detail}</p>
            </div>
          {/each}
        </aside>
      </div>
    </div>

    {#if comparison}
      <div class="comparison">
        <div class="section-line">
          <h3>{`Changes from v${comparison.before.version} to v${comparison.after.version}`}</h3>
          <button type="button" class="quiet-action" onclick={onHideComparison}>Hide diff</button>
        </div>
        <SkillVersionDiff before={comparison.before.files} after={comparison.after.files} />
      </div>
    {/if}
  </div>

  <aside class="side-col" aria-label="Bundle quality control and provenance">
    <div class="qc-ticket" class:flagged={hiddenCount > 0}>
      <div class="qc-banner">
        <h3>Security &amp; QC</h3>
        <span class="qc-stamp">{hiddenCount > 0 ? 'INSPECT' : 'PASSED'}</span>
      </div>
      <div class="qc-body">
        <div class="qc-scan">
          {#if hiddenCount > 0}
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M8 2.2L14 13H2L8 2.2zM8 6.4v3M8 11.2h.01" /></svg>
            <span>{`${hiddenCharactersLabel(hiddenCount)} found — inspect before pinning.`}</span>
          {:else}
            <svg aria-hidden="true" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round"><path d="M3 8.5l3.2 3.2L13 4.8" /></svg>
            <span>0 hidden Unicode characters detected.</span>
          {/if}
        </div>
        <div class="meter-block">
          <div class="meter-label">
            <span>File slots</span>
            <strong class="mono-val" data-numeric>{`${bundle.fileCount} / ${skillBudgetLimits.files}`}</strong>
          </div>
          <div class="seg-bar" aria-hidden="true">
            {#each meterBlocks as block (block)}
              <span class:filled={block < bundle.fileSegments}></span>
            {/each}
          </div>
        </div>
        <div class="meter-block">
          <div class="meter-label">
            <span>Bundle weight</span>
            <strong class="mono-val" data-numeric>{`${formatBytes(bundle.totalBytes)} / 5 MiB`}</strong>
          </div>
          <div class="seg-bar" aria-hidden="true">
            {#each meterBlocks as block (block)}
              <span class:filled={block < bundle.sizeSegments}></span>
            {/each}
          </div>
        </div>
        {#if shownSummary}
          <div class="qc-hash mono-val" title={shownSummary.contentHash}>
            {`sha256: ${shortHash(shownSummary.contentHash)}`}
          </div>
        {/if}
      </div>
    </div>

    <div class="spec-ledger">
      <section class="ledger-section">
        <h3>BYOC Delivery Path</h3>
        <div class="mini-pipe" aria-label="Skill version to loadout pin to BYOC container">
          <span class="pipe-node">{`SQLite v${version.version}`}</span>
          <svg class="pipe-arrow" aria-hidden="true" viewBox="0 0 12 12"><path d="M3 6h6M6.5 3.2L9.3 6L6.5 8.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
          <span class="pipe-node">Loadout pin</span>
          <svg class="pipe-arrow" aria-hidden="true" viewBox="0 0 12 12"><path d="M3 6h6M6.5 3.2L9.3 6L6.5 8.8" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" /></svg>
          <span class="pipe-node pipe-container">Container</span>
        </div>
        <p class="rail-note">
          {#if detail.references.defaultLoadouts > 0}
            {`Pinned in ${detail.references.defaultLoadouts} default ${detail.references.defaultLoadouts === 1 ? 'loadout' : 'loadouts'}. Mounted read-only at /loadout/skills on BYOC runs; never committed to git.`}
          {:else}
            Not yet pinned in a default loadout. Assign it to a role in Settings to mount it on BYOC runs.
          {/if}
        </p>
      </section>

      <section class="ledger-section">
        <div class="section-line">
          <h3>Files</h3>
          <span class="muted" data-numeric>{`${bundle.fileCount} ${bundle.fileCount === 1 ? 'file' : 'files'}`}</span>
        </div>
        <div class="files-columns">
          <ul class="files">{#each bundle.entries as file (file.path)}<li>{file.path}</li>{/each}</ul>
          <ul class="file-sizes" aria-hidden="true">{#each bundle.entries as file (file.path)}<li data-numeric>{formatBytes(file.bytes)}</li>{/each}</ul>
        </div>
      </section>

      <section class="ledger-section">
        <div class="history-head">
          <h3>History</h3>
          {#if version.version > 1}
            <button type="button" disabled={busy} onclick={onCompareCurrent}>
              {`Compare v${version.version - 1} → v${version.version}`}
            </button>
          {/if}
        </div>
        <ol class="history">
          {#each detail.versions as entry (entry.version)}
            <li class:current-rev={entry.version === version.version}>
              <strong class="mono-val" data-numeric>{`v${entry.version}`}</strong>
              <time datetime={entry.createdAt}>{new Date(entry.createdAt).toLocaleString()}</time>
              {#if entry.note}<span class="rev-note">{`“${entry.note}”`}</span>{/if}
              {#if entry.hiddenCharacters > 0}<span class="chip flag">{hiddenCharactersLabel(entry.hiddenCharacters)}</span>{/if}
            </li>
          {/each}
        </ol>
      </section>
    </div>
  </aside>
</div>
{/if}

<style>
  .layer-panel { display: grid; grid-template-columns: minmax(0, 1fr); gap: var(--space-4); padding: var(--space-5); }
  .check { display: grid; grid-template-columns: 105px 72px minmax(0, 1fr); gap: var(--space-2); padding: var(--space-3); border-top: 1px solid var(--line); }
  .check [data-state='clear'] { color: var(--green-ink); }
  .check [data-state='error'] { color: var(--red-ink); }
  .check [data-state='review'] { color: var(--amber-ink); }
  .pending span { color: var(--muted); }
  @media (prefers-reduced-motion: no-preference) {
    .pending span { animation: checking 900ms ease-in-out infinite alternate; }
    @keyframes checking { to { opacity: .65; } }
  }
  h3 { margin: 0; font-size: var(--text-section); font-weight: 700; }
  .plate-body { display: grid; grid-template-columns: minmax(0, 1.3fr) minmax(260px, .78fr); min-inline-size: 0; }
  .doc-col { display: grid; align-content: start; gap: var(--space-5); padding: var(--space-5); border-inline-end: 1px solid var(--line); min-inline-size: 0; }
  .side-col { display: grid; align-content: start; gap: var(--space-4); padding: var(--space-4); background: var(--canvas); min-inline-size: 0; }
  .yaml-card { border: 1px solid color-mix(in srgb, var(--action) 26%, var(--line)); border-radius: var(--radius); background: var(--canvas); overflow: hidden; }
  .yaml-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: var(--space-2) var(--space-4);
    background: var(--chrome);
    border-block-end: 1px solid var(--line);
  }
  .yaml-bar h3 { font-family: var(--mono); color: var(--action-hover); }
  .yaml-badge { font-family: var(--mono); font-size: var(--text-label); font-weight: 700; color: var(--action); }
  .frontmatter { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: var(--space-2) var(--space-4); margin: 0; padding: var(--space-3) var(--space-4); }
  .frontmatter dt { color: var(--muted); font-family: var(--mono); font-size: var(--text-label); font-weight: 650; }
  .frontmatter dd { margin: 0; font-size: var(--text-body); }
  .mono-val { font-family: var(--mono); }
  .advisory-note { display: block; margin-block-start: 2px; font-family: var(--font-ui); font-size: var(--text-label); }
  .playbook-section { display: grid; gap: var(--space-3); min-inline-size: 0; }
  .section-line { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .callout-grid { display: grid; grid-template-columns: minmax(0, 1fr) 196px; gap: var(--space-4); align-items: start; }
  .skill-body {
    min-inline-size: 0;
    padding: var(--space-4) var(--space-5);
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--surface);
    font-size: var(--text-roomy);
    line-height: 1.55;
  }
  .skill-body :global(:first-child) { margin-block-start: 0; }
  .skill-body :global(:last-child) { margin-block-end: 0; }
  .skill-body :global(h1) {
    margin: 0 0 var(--space-3);
    padding-block-end: var(--space-2);
    border-block-end: 1px solid var(--line);
    font-size: var(--text-section);
    font-weight: 700;
    color: var(--action-hover);
  }
  .skill-body :global(h2) {
    margin: var(--space-4) 0 var(--space-2);
    font-size: var(--text-roomy);
    font-weight: 700;
    color: var(--ink);
  }
  .skill-body :global(h3) {
    margin: var(--space-3) 0 var(--space-1);
    font-size: var(--text-body);
    font-weight: 700;
    color: var(--ink);
  }
  .skill-body :global(code) {
    padding: 0 4px;
    border: 1px solid var(--line);
    border-radius: var(--radius);
    background: var(--quiet);
    font-family: var(--mono);
    font-size: var(--text-label);
  }
  .callouts { display: grid; gap: var(--space-3); padding-block-start: var(--space-2); }
  .callout-note {
    position: relative;
    display: grid;
    gap: 2px;
    padding: var(--space-3);
    border: 1px solid color-mix(in srgb, var(--action) 42%, var(--line));
    border-radius: var(--radius);
    background: var(--selection);
  }
  .callout-note::before {
    content: '';
    position: absolute;
    inset-inline-start: -13px;
    inset-block-start: 16px;
    inline-size: 12px;
    block-size: 1.5px;
    background: var(--action);
  }
  .callout-head { font-size: var(--text-body); color: var(--ink); line-height: 1.3; }
  .callout-fig { font-family: var(--mono); font-size: var(--text-label); font-weight: 700; color: var(--action-hover); }
  .callout-note p { margin: 0; color: var(--muted); font-size: var(--text-label); line-height: 1.35; }
  .comparison { display: grid; gap: var(--space-3); padding-block-start: var(--space-3); border-block-start: 1px solid var(--line); }

  .qc-ticket { border: 1.5px solid var(--green-mark); border-radius: var(--radius); background: var(--surface); overflow: hidden; }
  .qc-ticket.flagged { border-color: var(--amber-mark); }
  .qc-banner {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
    padding: var(--space-3) var(--space-4);
    background: var(--green-fill);
    color: var(--green-ink);
    border-block-end: 1px dashed color-mix(in srgb, var(--green-mark) 45%, transparent);
  }
  .qc-ticket.flagged .qc-banner {
    background: var(--amber-fill);
    color: var(--amber-ink);
    border-block-end-color: color-mix(in srgb, var(--amber-mark) 50%, transparent);
  }
  .qc-stamp {
    padding: 1px 7px;
    border: 2px solid currentColor;
    border-radius: var(--radius);
    font-family: var(--mono);
    font-size: var(--text-label);
    font-weight: 700;
    letter-spacing: .06em;
    transform: rotate(-2deg);
  }
  .qc-body { display: grid; gap: var(--space-3); padding: var(--space-4); }
  .qc-scan { display: flex; align-items: flex-start; gap: var(--space-2); font-size: var(--text-label); font-weight: 600; color: var(--green-ink); }
  .qc-ticket.flagged .qc-scan { color: var(--amber-ink); }
  .qc-scan svg { flex: none; inline-size: 16px; block-size: 16px; margin-block-start: 1px; }
  .meter-block { display: grid; gap: var(--space-1); }
  .meter-label { display: flex; align-items: center; justify-content: space-between; gap: var(--space-2); font-size: var(--text-label); color: var(--muted); }
  .meter-label strong { color: var(--ink); }
  .seg-bar { display: grid; grid-template-columns: repeat(12, 1fr); gap: 3px; }
  .seg-bar span { block-size: 8px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); }
  .seg-bar span.filled { border-color: var(--action); background: var(--action); }
  .qc-hash { padding: var(--space-1) var(--space-2); border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); color: var(--muted); font-size: var(--text-label); }

  .spec-ledger { border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); overflow: hidden; }
  .ledger-section { display: grid; gap: var(--space-3); padding: var(--space-4); border-block-start: 1px solid var(--line); }
  .ledger-section:first-child { border-block-start: 0; }
  .mini-pipe { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-1); font-family: var(--mono); font-size: var(--text-label); font-weight: 700; }
  .pipe-node { padding: 3px 7px; border: 1px solid var(--line); border-radius: var(--radius); background: var(--quiet); color: var(--ink); }
  .pipe-node.pipe-container { border-color: var(--action); background: var(--action); color: var(--surface); }
  .pipe-arrow { inline-size: 12px; block-size: 12px; color: var(--action); }
  .rail-note { margin: 0; color: var(--muted); font-size: var(--text-label); line-height: 1.4; }
  .files-columns { display: grid; grid-template-columns: minmax(0, 1fr) auto; gap: 0 var(--space-3); }
  .files, .file-sizes, .history { margin: 0; padding: 0; list-style: none; }
  .files li, .file-sizes li {
    padding-block: var(--space-1);
    border-block-start: 1px dotted var(--line);
    font-family: var(--mono);
    font-size: var(--text-label);
  }
  .files li:first-child, .file-sizes li:first-child { border-block-start: 0; }
  .file-sizes li { color: var(--muted); text-align: end; white-space: nowrap; }
  .history-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .history li {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1) var(--space-2);
    padding: var(--space-2) var(--space-2);
    border-block-start: 1px solid var(--line);
    font-size: var(--text-label);
  }
  .history li.current-rev { background: var(--selection); border-radius: var(--radius); }
  .history time { color: var(--muted); font-size: var(--text-label); }
  .rev-note { color: var(--ink); }
  .flag { border-color: var(--question); color: var(--question); background: var(--question-surface); }

  @media (max-width: 1120px) {
    .plate-body { grid-template-columns: 1fr; }
    .doc-col { border-inline-end: 0; border-block-end: 1px solid var(--line); }
  }
  @media (max-width: 820px) {
    .callout-grid { grid-template-columns: 1fr; }
    .callout-note::before { display: none; }
  }
  @media (max-width: 560px) {
    .doc-col, .side-col, .layer-panel { padding-inline: var(--space-4); }
  }
  @media (prefers-reduced-motion: reduce) {
    .qc-stamp { transform: none; }
  }
</style>
