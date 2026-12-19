<script lang="ts">
  import { tick } from 'svelte';
  import { correspondingIndex, hunks, matchesInFile, pageFor, type FileJump } from '../file-position.js';
  import type { RunPullFileDto } from '../../../../shared/slices/runs/schemas.js';
  import { problemCode } from '../../../shell/http/client.js';
  import FileTree from '../../../shell/ui/FileTree.svelte';
  import CopyButton from '../../../shell/ui/CopyButton.svelte';
  import MiddleTruncate from '../../../shell/ui/MiddleTruncate.svelte';
  import PaneDivider from '../../../shell/layout/PaneDivider.svelte';
  import { preferences, shortcuts } from '../../../shell/ui/preferences.svelte.js';
  import { isEditable } from '../../../shell/ui/keys.js';
  import { parseDiffLines, type ParsedDiffLine } from '../diff-lines.js';
  import { readRunPullFile } from '../api.js';
  import { RUN_FILES_LINES_PER_PAGE } from '../constants.js';
  import type { LivePull } from '../model.js';

  const { runId, pull, selectedPath, onSelect, onRevisionChanged, local = false, jump, viewed }: {
    viewed: Set<string>;
    jump?: FileJump | undefined;
    local?: boolean;
    runId: string; pull: LivePull | null; selectedPath: string | null; onSelect: (path: string) => void;
    onRevisionChanged: () => void;
  } = $props();
  const paths = $derived(pull?.files.map((file) => file.path) ?? []);
  const index = $derived(selectedPath === null ? 0 : paths.indexOf(selectedPath));
  const selected = $derived(pull?.files[index]);
  const fileId = $derived(selected?.fileId);
  const fileProof = $derived(selected?.fileProof);
  const headSha = $derived(pull?.headSha);
  const baseSnapshot = $derived(pull?.baseSnapshot);
  const preview = $derived(headSha && baseSnapshot && fileId && fileProof ? { headSha, baseSnapshot, fileId, fileProof } : null);
  let query = $state('');
  const filtered = $derived(paths.filter((path) => path.toLowerCase().includes(query.trim().toLowerCase())));
  const position = $derived(selected ? filtered.indexOf(selected.path) : -1);
  const nextUnviewed = $derived.by(() => {
    if (!pull?.baseSnapshot) return;
    const available = new Set(pull.files.filter((file) => file.fileId && file.fileProof && !viewed.has(file.fileId))
      .map((file) => file.path));
    return [...filtered.slice(position + 1), ...filtered.slice(0, Math.max(0, position))].find((path) => available.has(path));
  });
  let width = $state(0), treeWidth = $state(240);
  const split = $derived(width > 684);
  const { flat, wrap, numbers } = $derived(preferences.runFiles);
  let explicitDiff = $state(false);
  let evidence = $state.raw<RunPullFileDto | null>(null);
  const fallback = $derived(evidence?.diff.state !== 'text' && evidence?.source.state === 'text');
  let temporaryView = $state<boolean>();
  let locationNote = $state('');
  let viewer = $state<HTMLPreElement>();
  const diff = $derived(temporaryView ?? (preferences.runFiles.diff && (!fallback || explicitDiff)));
  let error = $state('');
  let retry = $state(0);
  let page = $state(0);
  const content = $derived(diff ? evidence?.diff : evidence?.source);
  const lines = $derived.by<ParsedDiffLine[]>(() => {
    if (content?.state !== 'text' || !content.text) return [];
    return diff ? parseDiffLines(content.text)
      : content.text.split('\n').map((text, i) => ({ text, oldLine: null, newLine: i + 1, kind: 'ctx' }));
  });
  const perPage = RUN_FILES_LINES_PER_PAGE;
  let term = $state(''), match = $state(0), change = $state(-1);
  const changes = $derived(diff ? hunks(lines) : []);
  const hits = $derived(matchesInFile(lines, term));
  const hit = $derived(hits[match]);

  function resetPosition() {
    page = match = 0;
    term = '';
    change = -1;
  }

  function find(text: string) {
    term = text;
    match = 0;
    if (hit) void revealLine(hit.index, false);
  }

  async function revealLine(index: number, focus = true, alignTop = false) {
    const snapshot = evidence;
    page = pageFor(index);
    change = changes.findLastIndex((start) => start <= index);
    await tick();
    if (snapshot !== evidence || page !== pageFor(index)) return;
    const row = viewer?.children[index % perPage];
    if (row instanceof HTMLElement) {
      if (focus) row.focus({ preventScroll: true });
      (row.querySelector('mark') ?? row).scrollIntoView({ block: 'nearest', inline: 'nearest' });
      if (alignTop && viewer) {
        // A fractional line height can otherwise leave the preceding line inside the viewport.
        viewer.scrollTop = Math.ceil(viewer.scrollTop + row.getBoundingClientRect().top - viewer.getBoundingClientRect().top);
      }
    }
  }

  function locate(target: FileJump, file: RunPullFileDto) {
    if (target.head !== file.headSha || target.fileId !== file.fileId || target.base !== baseSnapshot || selected?.path !== target.path) return;
    if (target.line === undefined) return;
    const index = file.diff.state === 'text' ? parseDiffLines(file.diff.text).findIndex((line) => line.newLine === target.line) : -1;
    if (index >= 0) {
      temporaryView = true;
      void revealLine(index);
    } else if (file.source.state === 'text' && file.source.text && target.line <= file.source.text.split('\n').length) {
      temporaryView = false;
      locationNote = `Line ${target.line} is outside the loaded patch. Showing source.`;
      void revealLine(target.line - 1);
    } else locationNote = `Line ${target.line} is not available in the loaded comparison.`;
  }

  function changeView(showDiff: boolean) {
    if (showDiff === diff) return;
    const top = viewer?.getBoundingClientRect().top ?? 0;
    const first = viewer && [...viewer.children].findIndex((row, i) => {
      const kind = lines[page * perPage + i]?.kind;
      return kind !== 'hunk' && kind !== 'meta' && row.getBoundingClientRect().bottom > top;
    });
    const anchor = first !== undefined && first >= 0 ? lines[page * perPage + first] : undefined;
    temporaryView = undefined;
    locationNote = '';
    preferences.setRunFiles({ diff: showDiff });
    explicitDiff = showDiff;
    resetPosition();
    if (!evidence) return;
    const index = correspondingIndex(lines, anchor?.newLine ?? null);
    if (index !== null) void revealLine(index, true, true);
    else if (anchor?.kind === 'del') locationNote = 'A deleted line has no source position. Showing the start.';
    else if (lines.length) locationNote = 'No matching line in the loaded view. Showing the start.';
    else locationNote = 'No corresponding lines are available in this view.';
  }
  function fileKey(event: KeyboardEvent) {
    if (shortcuts.mode === 'off' || event.altKey !== (shortcuts.mode === 'modifier') || event.ctrlKey || event.metaKey ||
        event.isComposing || event.defaultPrevented || isEditable(event.target) || document.querySelector('dialog[open]')) return;
    const delta = event.code === 'BracketLeft' ? -1 : event.code === 'BracketRight' ? 1 : 0;
    const path = filtered[position + delta];
    if (!delta || !path) return;
    event.preventDefault();
    onSelect(path);
  }

  const baseRef = $derived(pull?.baseRef), baseSha = $derived(pull?.baseSha);
  $effect.pre(() => {
    void retry;
    void baseRef;
    void baseSha;
    error = '';
    evidence = null;
    temporaryView = undefined;
    locationNote = '';
    explicitDiff = false;
    resetPosition();
    const input = preview;
    if (!input) return;
    const controller = new AbortController();
    void readRunPullFile(runId, input, controller.signal).then((result) => {
      if (controller.signal.aborted) return;
      if (result.headSha !== input.headSha || result.fileId !== input.fileId) {
        onRevisionChanged();
      } else {
        evidence = result;
        if (jump) locate(jump, result);
      }
    }, (cause: unknown) => {
      if (controller.signal.aborted) return;
      if (problemCode(cause) === 'SNAPSHOT_CHANGED') onRevisionChanged();
      else error = 'File preview unavailable. Check repository access or try again.';
    });
    return () => controller.abort();
  });
</script>

<svelte:window onkeydown={fileKey} />
<section class="sheet explorer" aria-label="Changed files" bind:clientWidth={width}>
  <div class="bar">
    <strong>Changed files{#if pull} · {paths.length}{pull.filesComplete ? '' : '+'}{/if}</strong>
    {#if pull}
      <code>{pull.headSha.slice(0, 8)}</code>
      {#if !pull.filesComplete}<span class="muted">Partial file list</span>{/if}
      {#if paths.length}<span data-numeric>{viewed.size} viewed in loaded files</span>{/if}
      {#if !local}<a href={pull.url} target="_blank" rel="noreferrer">Open PR #{pull.number} on GitHub</a>{/if}
    {/if}
  </div>
  {#if !paths.length}
    <p>{pull?.filesComplete ? 'No changed files.' : local ? 'Comparison unavailable. Check both refs and refresh the run.'
      : 'No file list available. Check GitHub status to refresh the pull request.'}</p>
  {:else}
    <div class="split" style:grid-template-columns={split ? `${treeWidth}px 8px minmax(0,1fr)` : undefined}>
      <div class="paths">
        <div class="bar">
          <input type="search" aria-label="Filter changed files" placeholder="Filter paths" bind:value={query} />
          <button type="button" aria-pressed={!flat} onclick={() => preferences.setRunFiles({ flat: false })}>Tree</button>
          <button type="button" aria-pressed={flat} onclick={() => preferences.setRunFiles({ flat: true })}>List</button>
        </div>
        {#if filtered.length}<FileTree paths={filtered} selected={selected?.path ?? null} {flat} {onSelect} />
        {:else}<p role="status">No files match.</p>{/if}
      </div>
      {#if split}
        <PaneDivider storageKey="runFiles.tree" axis="x" label="File tree width" value={treeWidth} initial={240}
          min={160} max={width - 420} onResize={(px) => { treeWidth = px; }} />
      {/if}
      <div class="file">
        <div class="bar">
          <button type="button" aria-pressed={!diff} onclick={() => changeView(false)}>Source</button>
          <button type="button" aria-pressed={diff} onclick={() => changeView(true)}>Diff</button>
          <button type="button" aria-pressed={numbers} onclick={() => preferences.setRunFiles({ numbers: !numbers })}>Line numbers</button>
          <button type="button" aria-pressed={wrap} onclick={() => preferences.setRunFiles({ wrap: !wrap })}>Wrap lines</button>
          <button type="button" disabled={position <= 0} onclick={() => onSelect(filtered[position - 1]!)}>Previous file</button>
          <button type="button" disabled={position >= filtered.length - 1} onclick={() => onSelect(filtered[position + 1]!)}>Next file</button>
          <button type="button" disabled={!nextUnviewed} onclick={() => nextUnviewed && onSelect(nextUnviewed)}>Next unviewed</button>
          {#if position >= 0}<span data-numeric>File {position + 1} of {filtered.length}</span>
          {:else if selected}
            <span>Current file outside filter</span>
            <button type="button" onclick={() => { query = ''; }}>Reveal</button>
          {/if}
        </div>
        {#if selected}
          <div class="bar path">
            <MiddleTruncate text={selected.path} mono maxChars={60} />
            {#if preview}
              {@const id = preview.fileId}
              <label><input type="checkbox" checked={viewed.has(id)}
                onchange={(event) => event.currentTarget.checked ? viewed.add(id) : viewed.delete(id)} /> Viewed this revision</label>
            {/if}
            <CopyButton text={selected.path} label="Copy path" quiet />
            {#if content?.state === 'text' && content.text}
              <CopyButton text={content.text} label={diff ? 'Copy patch' : 'Copy source'} quiet />
            {/if}
            {#if selected.previousPath}<span class="muted">Renamed from {selected.previousPath}</span>{/if}
            {#if diff}<span class="muted">Provider patch · may be partial</span>
            {:else if fallback && preferences.runFiles.diff}<span class="muted">Patch unavailable. Showing source.</span>{/if}
          </div>
        {/if}
        {#if locationNote}<p role="status">{locationNote}</p>{/if}
        {#if !preview}
          <p>{selected ? 'Preview unavailable at this revision.' : 'This file is no longer listed. Select a file to inspect.'}</p>
        {:else if error}
          <p role="alert">{error} <button type="button" onclick={() => { retry++; }}>Retry</button></p>
        {:else if !content}
          <p role="status">Loading preview…</p>
        {:else if lines.length}
          <div class="bar find">
            <input type="search" aria-label="Find in file" placeholder="Find in file" value={term}
              oninput={(event) => find(event.currentTarget.value)} />
            {#if term}
              {#if hit}
                <span data-numeric role="status">Match {match + 1} of {hits.length} in loaded {diff ? 'patch' : 'source'}</span>
                <button type="button" disabled={!match} onclick={() => void revealLine(hits[--match]!.index)}>Previous match</button>
                <button type="button" disabled={match + 1 >= hits.length} onclick={() => void revealLine(hits[++match]!.index)}>Next match</button>
              {:else}<span role="status">No matches in the loaded {diff ? 'patch' : 'source'}.</span>{/if}
            {/if}
            {#if changes.length}
              <button type="button" disabled={change <= 0} onclick={() => void revealLine(changes[change - 1]!)}>Previous change</button>
              <button type="button" disabled={change + 1 >= changes.length} onclick={() => void revealLine(changes[change + 1]!)}>Next change</button>
              {#if change >= 0}
                {@const caption = lines[changes[change]!]!.hunkContext}
                <span data-numeric>Change {change + 1} of {changes.length}{caption ? ` · ${caption}` : ''}</span>
              {/if}
            {/if}
          </div>
          {#key `${headSha}:${fileId}:${diff}:${page}`}
            <!-- svelte-ignore a11y_no_noninteractive_tabindex (Scrollable source needs keyboard access.) -->
            <pre bind:this={viewer} class:numbers class:wrap class:diff tabindex="0" role="region" aria-label="Read-only file preview">{#each lines.slice(page * perPage, (page + 1) * perPage) as line, i}<span tabindex="-1" data-number={diff ? `${line.oldLine ?? ''}`.padStart(6) + `${line.newLine ?? ''}`.padStart(7) : line.newLine} data-kind={line.kind}>{#if hit?.index === page * perPage + i}{line.text.slice(0, hit.offset)}<mark>{term}</mark>{line.text.slice(hit.offset + term.length)}{:else}{line.text}{/if}</span>{/each}</pre>
          {/key}
          {#if lines.length > perPage}
            <div class="bar">
              <button type="button" disabled={!page} onclick={() => { page--; }}>Previous lines</button>
              Lines {page * perPage + 1}–{Math.min(lines.length, (page + 1) * perPage)} of {lines.length}
              <button type="button" disabled={(page + 1) * perPage >= lines.length} onclick={() => { page++; }}>Next lines</button>
            </div>
          {/if}
        {:else}
          <p>{content.state === 'text' ? diff ? 'Empty patch.' : 'Empty file.'
            : content.state === 'removed' ? 'File removed. Inspect the provider patch instead.'
            : content.state === 'binary' ? 'Binary or non-UTF-8 data cannot be displayed.'
            : content.state === 'too_large' ? 'This preview exceeds the 256 KiB limit.'
            : diff ? 'Patch unavailable from the provider.' : 'Source unavailable from the provider.'}</p>
        {/if}
      </div>
    </div>
  {/if}
</section>

<style>
  .explorer { container-type: inline-size; overflow-wrap: anywhere; }
  .split { display: grid; grid-template-columns: minmax(190px, 24%) minmax(0, 1fr); }
  .paths { overflow: auto; max-block-size: 66vh; border-inline-end: 1px solid var(--line); background: var(--canvas); }
  .bar { display: flex; flex-wrap: wrap; align-items: center; gap: var(--space-2); padding: var(--space-2) var(--space-3); border-block-end: 1px solid var(--line); }
  .bar a { margin-inline-start: auto; }
  .path { background: var(--quiet); }
  button { font-size: var(--text-label); padding: 2px 7px; border-color: var(--line); min-height: var(--target); }
  button[aria-pressed='true'] { background: var(--selection); color: var(--action-hover); border-color: var(--action); }
  .file { min-inline-size: 0; }
  code, pre { font: var(--text-body)/1.55 var(--mono); }
  pre { overflow: auto; max-block-size: 60vh; margin: 0; padding-block: var(--space-2); tab-size: 4; }
  pre span { display: block; min-block-size: 1.55em; min-inline-size: 100%; inline-size: max-content; padding-inline: var(--space-3); }
  .wrap span { white-space: pre-wrap; inline-size: auto; overflow-wrap: anywhere; }
  pre span:focus { outline: 2px solid var(--action); outline-offset: -2px; }
  .numbers span { padding-inline-start: 8ch; }
  .numbers span::before { display: inline-block; width: 6ch; margin-inline: -7ch 1ch; text-align: end; content: attr(data-number); color: var(--muted); user-select: none; }
  .numbers.diff span { padding-inline-start: 15ch; }
  .numbers.diff span::before { width: 13ch; margin-inline-start: -14ch; white-space: pre; }
  [data-kind=add] { background: var(--green-fill); }
  [data-kind=del] { background: var(--red-fill); }
  [data-kind=hunk] { background: var(--slate-fill); color: var(--blue-ink); font-weight: 600; }
  [data-kind=meta] { color: var(--muted); }
  input[type=search] { inline-size: 100%; }
  label { display: inline-flex; align-items: center; min-block-size: var(--target); gap: var(--space-1); font-size: var(--text-label); }
  .find { font-size: var(--text-label); }
  .find input { flex: 1 1 12rem; min-inline-size: 0; }
  mark { background: var(--selection); color: var(--action-hover); text-decoration: underline; }
  p { margin: var(--space-4); }
  @container (max-width: 684px) {
    .split { grid-template-columns: minmax(0, 1fr); }
    .paths { border-inline-end: 0; max-block-size: 28vh; }
  }
</style>
