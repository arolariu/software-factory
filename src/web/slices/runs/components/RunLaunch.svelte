<script lang="ts">
  import { onMount } from 'svelte';
  import type { IssueDetailDto } from '../../../../shared/slices/issues/schemas.js';
  import type { RunOptionsDto, StartRunDto } from '../../../../shared/slices/runs/schemas.js';
  import { accessProblem, requestVersion } from '../../../shell/http/client.js';
  import { useShell } from '../../../shell/context.js';
  import { trackAction } from '../../../shell/telemetry/actions.js';
  import { WORK_MODE_LABELS } from '../constants.js';
  import { prerequisiteHref, reasonText } from '../labels.js';
  import { confirmedRunId, defaultRunLaunch, isWorkMode, launchFacts, readRunOptions, runStartRefusal, runStartRetryHint, startRun } from '../api.js';
  import type { RunLaunch, RunLaunchControl } from '../types.js';

  type Options = RunOptionsDto;
  type WorkMode = keyof Options['workModes'];
  type StartRun = StartRunDto;

  let { issue, connectionId, lifetime, onStarted, onAccessLost, initialRefusal, control }: {
    issue: IssueDetailDto['issue']; connectionId: string; lifetime: AbortSignal;
    onStarted?: (runId: string) => void; onAccessLost: (error: unknown) => boolean;
    initialRefusal?: string | undefined;
    control?: RunLaunchControl;
  } = $props();

  const panel = new AbortController();
  const shell = useShell();
  const starts = requestVersion();
  const fieldId = $props.id();
  const modes = [
    ['github_managed', `${WORK_MODE_LABELS.github_managed} (@copilot)`],
    ['factory_managed', `${WORK_MODE_LABELS.factory_managed} (local SDK)`],
  ] as const;
  let options = $state<Options>();
  const supportedModes = $derived(modes.filter(([mode]) => {
    const status = options?.workModes[mode];
    return !status || status.available || status.reasonCode !== 'PLATFORM_UNSUPPORTED';
  }));
  const models = $derived(options?.models.items ?? []);
  let loadFailed = $state(false);
  let reading = false;
  let configuring = $state(false);
  let requiresChoice = $state(false);
  let gear = $state<HTMLButtonElement>();
  let workMode = $state<WorkMode>();
  let plannerId = $state('');
  let plannerEffort = $state('');
  let implementerId = $state('');
  let implementerEffort = $state('');
  let reviewerId = $state('');
  let mergerId = $state('');
  let attempt = $state<{ input: StartRun; state: 'starting' | 'retry'; retryHint?: string | undefined }>();
  const status = $derived(control?.state ?? attempt?.state);
  let problem = $state('');

  const account = $derived(options?.start.available ? options.copilotAccountId : null);
  const modeModels = $derived(models.filter((model) => workMode && model.workModes.includes(workMode)));
  const planner = $derived(modeModels.find((model) => model.id === plannerId));
  const implementer = $derived(modeModels.find((model) => model.id === implementerId));
  // A reviewer from another family is offered first.
  const reviewers = $derived([
    ...modeModels.filter((model) => model.family !== implementer?.family),
    ...modeModels.filter((model) => model.family === implementer?.family),
  ]);
  const reviewer = $derived(reviewers.find((model) => model.id === reviewerId));
  const merger = $derived(modeModels.find((model) => model.id === mergerId));
  const sameFamily = $derived(!!implementer && implementer.family === reviewer?.family);
  const configuredLaunch = $derived<RunLaunch | undefined>(!account || !workMode || !planner || !options?.workModes[workMode]?.available
    ? undefined
    : workMode === 'github_managed'
      ? {
        copilotAccountId: account, workMode: 'github_managed', planner: { model: planner.id },
        ...(mergerId === 'auto' ? { merger: { model: 'auto' } } : merger && { merger: { model: merger.id } }),
      }
      : implementer && reviewer
        ? {
          copilotAccountId: account, workMode,
          planner: { model: planner.id, ...(plannerEffort && { reasoningEffort: plannerEffort }) },
          implementer: { model: implementer.id, ...(implementerEffort && { reasoningEffort: implementerEffort }) },
          reviewer: { model: reviewer.id },
          ...(merger && { merger: { model: merger.id } }),
        }
        : undefined);

  onMount(() => {
    if (initialRefusal) withdraw(initialRefusal);
    else void loadOptions();
    return () => {
      starts.next();
      panel.abort();
    };
  });

  function withdraw(reason: string) {
    problem = reason;
    options = undefined;
    loadFailed = true;
    // A fresh offer may default to a different host than the owner chose.
    requiresChoice = true;
  }

  async function loadOptions(refresh = false) {
    if (reading || status || panel.signal.aborted || lifetime.aborted) return;
    const expired = problem === 'ACCESS_UNVERIFIED';
    if (options) requiresChoice = true;
    options = undefined;
    reading = true;
    loadFailed = false;
    problem = '';
    const signal = AbortSignal.any([lifetime, panel.signal]);
    const requested = connectionId;
    try {
      if (expired) {
        await shell.checkAccess(requested, 'expired');
        if (signal.aborted || requested !== connectionId) return;
      }
      const loaded = await readRunOptions(requested, refresh ? { refresh: '1' } : {}, signal);
      if (signal.aborted || requested !== connectionId) return;
      // A connection-level offer cannot establish that this issue is free to start.
      if (issue.run !== null) return withdraw(loaded.start.available ? 'RUN_NOT_OFFERED' : loaded.start.reasonCode);
      options = loaded;
      if (requiresChoice) configure();
    } catch (error) {
      if (signal.aborted || requested !== connectionId) return;
      const access = accessProblem(error);
      // Access recovery can close the panel before the owner can choose again.
      if (access === 'ACCESS_UNVERIFIED') control?.accessUnverified();
      if (onAccessLost(error)) return;
      if (access) withdraw(access);
      else loadFailed = true;
    } finally { reading = false; }
  }

  function configure() {
    configuring = true;
    const defaults = options?.defaults;
    const availableMode = (mode: string | undefined): mode is WorkMode =>
      isWorkMode(mode) && options?.workModes[mode]?.available === true;
    workMode = requiresChoice ? undefined : availableMode(defaults?.workMode) ? defaults.workMode
      : supportedModes.find(([mode]) => availableMode(mode))?.[0];
    plannerId = defaults?.planner.model ?? '';
    plannerEffort = defaults?.planner.reasoningEffort ?? '';
    implementerId = defaults?.implementer.model ?? '';
    implementerEffort = defaults?.implementer.reasoningEffort ?? '';
    reviewerId = defaults?.reviewer.model ?? '';
    mergerId = defaults?.merger?.model ?? '';
  }

  function cancel() {
    configuring = false;
    gear?.focus();
  }

  function begin(launch: RunLaunch) {
    if (control) control.start(launch);
    else void send({ startRequestId: crypto.randomUUID(), workItemKey: issue.key, ...launch });
  }

  function retry() {
    if (control) control.retry();
    else if (attempt) void send(attempt.input);
  }

  async function send(input: StartRun) {
    if (attempt?.state === 'starting') return;
    const previous = attempt;
    const id = connectionId, ticket = starts.next(), owner = shell.drafts;
    const binding = owner.forConnection(id);
    const current = () => !lifetime.aborted && starts.current(ticket) && id === connectionId && input.workItemKey === issue.key &&
      owner === shell.drafts && binding === owner.forConnection(id);
    attempt = { input, state: 'starting' };
    problem = '';
    try {
      const receipt = await trackAction('ui.action.run.launch', {
        'ui.component': 'RunLaunch',
        'connection.id': id,
        'run.mode': input.workMode,
      }, (ctx) => startRun(id, input, lifetime, ctx, () => {
        if (!current()) throw new DOMException('Run start retired', 'AbortError');
      }));
      if (!current()) return;
      const runId = confirmedRunId(receipt);
      const message = `Run started · #${issue.key} ${issue.title}`;
      shell.showToast(message, () => shell.navigate(`/runs/${encodeURIComponent(runId)}`));
      onStarted?.(runId);
    } catch (error) {
      if (!current() || onAccessLost(error)) return;
      const refusal = runStartRefusal(error, !!previous);
      attempt = refusal ? undefined : { input, state: 'retry', retryHint: runStartRetryHint(error) ?? previous?.retryHint };
      if (refusal) withdraw(refusal);
    }
  }
</script>

{#snippet modelOptions(choices: Options['models']['items'])}
  <option value="">Choose a model</option>
  {#each choices as model (model.id)}<option value={model.id}>{model.name}</option>{/each}
{/snippet}

{#snippet effortOptions(model: Options['models']['items'][number] | undefined)}
  <option value="">Default</option>
  {#each model?.supportedEfforts ?? [] as choice (choice)}<option>{choice}</option>{/each}
{/snippet}

<div class="run-launch">
  {#if status === 'starting'}
    <button class="primary" type="button" disabled>Starting run...</button>
  {:else if status === 'retry'}
    <p role="status">Start wasn't confirmed. Retrying uses the same request. {control?.retryHint ?? attempt?.retryHint ?? ''}</p>
    <button class="primary" type="button" onclick={retry}>Retry start</button>
  {:else if loadFailed}
    {@const fix = problem && prerequisiteHref(problem)}
    <p role="alert">{problem
      ? reasonText(problem, 'The selected run options are unavailable. Reload them before starting a run.')
      : 'Could not check run options.'}</p>
    {#if fix}<a href={fix}>Open settings</a>{/if}
    {#if problem === 'GENERATION_ADVANCED'}
      <button type="button" onclick={() => void shell.refreshSession?.()}>Refresh connections</button>
    {:else}
      <button type="button" onclick={() => void loadOptions(true)}>
        {problem === 'ACCESS_UNVERIFIED' ? 'Check repository access' : 'Retry loading options'}
      </button>
    {/if}
  {:else if !options}
    <p class="muted" role="status">Checking run options...</p>
  {:else}
    {@const defaultLaunch = requiresChoice ? undefined : defaultRunLaunch(options)}
    {@const mode = options.defaults && isWorkMode(options.defaults.workMode) && options.workModes[options.defaults.workMode]}
    {@const blocked = !options.start.available ? options.start.reasonCode : mode && !mode.available ? mode.reasonCode : null}
    {@const fix = blocked && prerequisiteHref(blocked)}
    {@const startNote = blocked ? reasonText(blocked) : defaultLaunch ? ''
      : requiresChoice ? 'Choose a runtime in Configure run.' : 'Choose models in Configure run.'}
    {#if !configuring}
      {#if defaultLaunch}
        <span class="note" id={`${fieldId}-preview`}>{launchFacts(defaultLaunch, options).slice(0, 2)
          .map(({ label, value }) => `${label}: ${value}`).join(' · ')}</span>
      {/if}
      <button class="primary" type="button" disabled={!defaultLaunch} aria-describedby={startNote ? `${fieldId}-start` : `${fieldId}-preview`}
        onclick={() => defaultLaunch && begin(defaultLaunch)}>Start run</button>
    {/if}
    <button bind:this={gear} class="gear" type="button" aria-label="Configure run" aria-expanded={configuring}
      onclick={() => configuring ? cancel() : configure()}>
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2.2"/><path stroke-width="2.6" stroke-linecap="butt" d="M12 3.4V6m0 12v2.6M3.4 12H6m12 0h2.6M5.92 5.92l1.84 1.84m8.48 8.48 1.84 1.84M5.92 18.08l1.84-1.84m8.48-8.48 1.84-1.84"/></svg>
    </button>
    <button type="button" class="quiet-action" onclick={() => void loadOptions(true)}>Reload options</button>
    {#if startNote && !configuring}<span class="note" id={`${fieldId}-start`}>{startNote}</span>{/if}
    {#if fix}<a href={fix}>Open settings</a>{/if}
    <p class="note metadata-notice">Run metadata (including custom instructions and feedback) is synced to the repository's artifact branch and is visible to repository readers on public or shared repositories.</p>
    {#if configuring}
      <div class="configure" role="group" aria-labelledby={`${fieldId}-title`}>
        <p id={`${fieldId}-title`}><strong>Configure run</strong> · {`#${issue.key} ${issue.title}`}</p>
        <fieldset>
          <legend>Work mode</legend>
          <div class="modes">
            {#each supportedModes as [mode, label] (mode)}
              {@const availability = options.workModes[mode]}
              <span class="mode">
                <label>
                  <input type="radio" name={`${fieldId}-mode`} checked={workMode === mode} disabled={!availability.available}
                    aria-describedby={availability.available ? undefined : `${fieldId}-${mode}`} onchange={() => { workMode = mode; }} />
                  <span>{label}</span>
                </label>
                {#if !availability.available}<span class="note" id={`${fieldId}-${mode}`}>{reasonText(availability.reasonCode)}</span>{/if}
              </span>
            {/each}
          </div>
        </fieldset>
        {#if !options.models.availability.available}<p class="note">{reasonText(options.models.availability.reasonCode)}</p>{/if}
        {#if workMode}
          <div class="fields">
            <div class="field">
              <label for={`${fieldId}-planner`}>Planner model</label>
              <select id={`${fieldId}-planner`} bind:value={plannerId} onchange={() => { plannerEffort = ''; }}>
                {@render modelOptions(modeModels)}
              </select>
            </div>
            <div class="field">
              <label for={`${fieldId}-merger`}>Merger model</label>
              <select id={`${fieldId}-merger`} bind:value={mergerId}>
                {#if workMode === 'github_managed'}<option value="auto">Auto (implementer fallback)</option>{/if}
                {@render modelOptions(modeModels)}
              </select>
            </div>
            {#if workMode === 'github_managed'}
              <span class="note">Copilot's work in the pull request uses GitHub's Auto model.</span>
            {:else}
              <div class="field">
                <label for={`${fieldId}-planner-effort`}>Planner effort</label>
                <select id={`${fieldId}-planner-effort`} bind:value={plannerEffort}>
                  {@render effortOptions(planner)}
                </select>
              </div>
              <div class="field">
                <label for={`${fieldId}-implementer`}>Implementer model</label>
                <select id={`${fieldId}-implementer`} bind:value={implementerId} onchange={() => { implementerEffort = ''; }}>
                  {@render modelOptions(modeModels)}
                </select>
              </div>
              <div class="field">
                <label for={`${fieldId}-implementer-effort`}>Implementer effort</label>
                <select id={`${fieldId}-implementer-effort`} bind:value={implementerEffort}>
                  {@render effortOptions(implementer)}
                </select>
              </div>
              <div class="field">
                <label for={`${fieldId}-reviewer`}>Reviewer model</label>
                <select id={`${fieldId}-reviewer`} bind:value={reviewerId} aria-describedby={sameFamily ? `${fieldId}-family` : undefined}>
                  {@render modelOptions(reviewers)}
                </select>
              </div>
              {#if sameFamily}<span class="note" id={`${fieldId}-family`}>Same family as the implementer.</span>{/if}
            {/if}
          </div>
        {/if}
        <div class="actions">
          <button type="button" onclick={cancel}>Cancel</button>
          <button class="primary" type="button" disabled={!configuredLaunch}
            onclick={() => configuredLaunch && begin(configuredLaunch)}>Start run</button>
        </div>
      </div>
    {/if}
  {/if}
</div>

<style>
  .run-launch { display: flex; flex-wrap: wrap; align-items: center; min-inline-size: 0; gap: var(--space-3); border-block-start: 1px solid var(--line); padding-block-start: var(--space-3); }
  p { margin: 0; overflow-wrap: anywhere; }
  .configure, .metadata-notice { flex-basis: 100%; }
  .note { color: var(--muted); font-size: var(--text-label); font-weight: 600; line-height: 1.4; overflow-wrap: anywhere; }
  .gear { display: inline-flex; align-items: center; justify-content: center; inline-size: var(--control-roomy); padding: 0; }
  .gear svg { width: 16px; height: 16px; }
  .gear[aria-expanded='true'] { border-color: var(--action); background: var(--selection); color: var(--action-hover); }
  .configure { display: grid; min-inline-size: 0; gap: var(--space-3); padding: var(--space-3); border: 1px solid var(--line); border-radius: var(--radius); background: var(--surface); }
  fieldset { min-inline-size: 0; margin: 0; padding: 0; border: 0; }
  legend { padding: 0; margin-block-end: .25rem; font-weight: 600; }
  .modes, .fields, .actions { display: flex; flex-wrap: wrap; gap: .45rem 1rem; }
  .modes { align-items: center; }
  .mode, .mode label { display: inline-flex; flex-wrap: wrap; align-items: center; gap: .35rem; }
  .mode input { min-height: 0; margin: 0; padding: 0; accent-color: var(--action); }
  .fields { align-items: end; }
  .field { display: grid; flex: 1 1 164px; gap: .2rem; min-inline-size: 0; max-inline-size: 100%; }
  .field select { min-inline-size: 0; }
  .actions { gap: .5rem; justify-content: flex-end; }
</style>
