<script lang="ts">
  import { onMount } from 'svelte';
  import type { IssueDetailDto } from '../../../../shared/slices/issues/schemas.js';
  import type { RunOptionsDto, StartRunDto } from '../../../../shared/slices/runs/schemas.js';
  import { problemCode, requestVersion } from '../../../shell/http/client.js';
  import { useShell } from '../../../shell/context.js';
  import { trackAction } from '../../../shell/telemetry/actions.js';
  import { prerequisiteHref, reasonText, workModeLabel } from '../labels.js';
  import { byocRunnerOptionLabel, defaultByocRunnerId, defaultRunLaunch, isWorkMode, launchFacts, readRunOptions, safeRunId, startRun } from '../api.js';

  type Options = RunOptionsDto;
  type WorkMode = keyof Options['workModes'];
  type StartRun = StartRunDto;
  type Launch = Omit<StartRun, 'startRequestId' | 'workItemKey'>;

  let { issue, connectionId, lifetime, onStarted, onAccessLost }: {
    issue: IssueDetailDto['issue']; connectionId: string; lifetime: AbortSignal;
    onStarted: (runId: string) => void; onAccessLost: (error: unknown) => boolean;
  } = $props();

  const panel = new AbortController();
  const shell = useShell();
  const starts = requestVersion();
  const fieldId = $props.id();
  const modes = [
    ['github_managed', `${workModeLabel.github_managed} (@copilot)`],
    ['factory_managed', `${workModeLabel.factory_managed} (local SDK)`],
    ['byoc', `${workModeLabel.byoc} (paired runner)`],
  ] as const;
  let options = $state<Options>();
  const supportedModes = $derived(modes.filter(([mode]) => {
    const status = options?.workModes[mode];
    return !status || status.available || status.reasonCode !== 'PLATFORM_UNSUPPORTED';
  }));
  let models = $state<Options['models']['items']>([]);
  let loadFailed = $state(false);
  let reading = false;
  let configuring = $state(false);
  let gear = $state<HTMLButtonElement>();
  let workMode = $state<WorkMode>('factory_managed');
  let runnerId = $state('');
  let plannerId = $state('');
  let plannerEffort = $state('');
  let implementerId = $state('');
  let implementerEffort = $state('');
  let reviewerId = $state('');
  let mergerId = $state('');
  let attempt = $state<{ input: StartRun; state: 'starting' | 'retry' }>();
  let problem = $state('');

  const account = $derived(options?.start.available ? options.copilotAccountId : null);
  const byocRunners = $derived(options?.byocRunners ?? []);
  const selectedRunner = $derived(byocRunners.find((runner) => runner.id === runnerId && runner.online && runner.engineAvailable));
  const plannerModels = $derived(models.filter((model) => model.workModes.includes(workMode)));
  const planner = $derived(plannerModels.find((model) => model.id === plannerId));
  const implementers = $derived(models.filter((model) => model.workModes.includes(workMode)));
  const implementer = $derived(implementers.find((model) => model.id === implementerId));
  // A reviewer from another family is offered first.
  const reviewers = $derived([
    ...implementers.filter((model) => model.family !== implementer?.family),
    ...implementers.filter((model) => model.family === implementer?.family),
  ]);
  const reviewer = $derived(reviewers.find((model) => model.id === reviewerId));
  const mergerModels = $derived(models.filter((model) => model.workModes.includes(workMode)));
  const merger = $derived(mergerModels.find((model) => model.id === mergerId));
  const sameFamily = $derived(!!implementer && implementer.family === reviewer?.family);
  const configuredLaunch = $derived<Launch | undefined>(!account || !planner || !options?.workModes[workMode]?.available
    ? undefined
    : workMode === 'github_managed'
      ? {
        copilotAccountId: account, workMode: 'github_managed', planner: { model: planner.id },
        ...(mergerId === 'auto' ? { merger: { model: 'auto' } } : merger && { merger: { model: merger.id } }),
      }
      : implementer && reviewer && (workMode !== 'byoc' || selectedRunner)
        ? {
          copilotAccountId: account, workMode,
          ...(workMode === 'byoc' && selectedRunner && { runnerId: selectedRunner.id }),
          planner: { model: planner.id, ...(plannerEffort && { reasoningEffort: plannerEffort }) },
          implementer: { model: implementer.id, ...(implementerEffort && { reasoningEffort: implementerEffort }) },
          reviewer: { model: reviewer.id },
          ...(merger && { merger: { model: merger.id } }),
        }
        : undefined);

  function modeAvailability(loaded: Options, mode: WorkMode) {
    return loaded.workModes[mode] ?? { available: false as const, reasonCode: 'BYOC_NO_RUNNER' };
  }

  onMount(() => {
    void loadOptions();
    return () => {
      starts.next();
      panel.abort();
    };
  });

  async function loadOptions() {
    if (reading || panel.signal.aborted || lifetime.aborted) return;
    reading = true;
    loadFailed = false;
    const signal = AbortSignal.any([lifetime, panel.signal]);
    const requested = connectionId;
    try {
      const loaded = await readRunOptions(requested, null, signal);
      if (signal.aborted || requested !== connectionId) return;
      models = loaded.models.items;
      options = loaded;
    } catch (error) {
      if (!signal.aborted && requested === connectionId && !onAccessLost(error)) loadFailed = true;
    } finally { reading = false; }
  }

  function toggleConfigure() {
    configuring = !configuring;
    if (!configuring) return;
    const defaults = options?.defaults;
    const availableMode = (mode: string | undefined): mode is WorkMode =>
      isWorkMode(mode) && options?.workModes[mode]?.available === true;
    workMode = availableMode(defaults?.workMode) ? defaults.workMode
      : supportedModes.find(([mode]) => availableMode(mode))?.[0] ?? supportedModes[0]?.[0] ?? 'github_managed';
    runnerId = defaultByocRunnerId(options?.byocRunners) ?? '';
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

  function begin(launch: Launch) {
    void send({ startRequestId: crypto.randomUUID(), workItemKey: issue.key, ...launch });
  }

  async function send(input: StartRun) {
    const ticket = starts.next();
    attempt = { input, state: 'starting' };
    problem = '';
    try {
      const receipt = await trackAction('ui.action.run.launch', {
        'ui.component': 'RunLaunch',
        'connection.id': connectionId,
        'run.mode': input.workMode,
      }, (ctx) => startRun(connectionId, input, lifetime, ctx));
      if (receipt.state !== 'planning') throw new Error('Unconfirmed receipt');
      if (!starts.current(ticket)) return;
      const runId = safeRunId(receipt.runId);
      const message = `Run started · #${issue.key} ${issue.title}`;
      shell.showToast(message, runId ? () => shell.navigate(`/runs/${encodeURIComponent(runId)}`) : undefined);
      if (runId) onStarted(runId);
    } catch (error) {
      if (lifetime.aborted || onAccessLost(error) || !starts.current(ticket)) return;
      const code = problemCode(error);
      if (code) {
        attempt = undefined;
        problem = reasonText(code);
      } else attempt = { input, state: 'retry' };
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
  {#if loadFailed}
    <p role="alert">Could not check run options.</p>
    <button type="button" onclick={loadOptions}>Retry loading options</button>
  {:else if !options}
    <p class="muted" role="status">Checking run options...</p>
  {:else if attempt?.state === 'starting'}
    <button class="primary" type="button" disabled>Starting run...</button>
  {:else if attempt}
    {@const input = attempt.input}
    <p role="status">Start wasn't confirmed. Retrying uses the same request.</p>
    <button class="primary" type="button" onclick={() => void send(input)}>Retry start</button>
  {:else}
    {@const defaultLaunch = defaultRunLaunch(options)}
    {@const mode = options.defaults && isWorkMode(options.defaults.workMode) && options.workModes[options.defaults.workMode]}
    {@const blocked = !options.start.available ? options.start.reasonCode : mode && !mode.available ? mode.reasonCode : null}
    {@const fix = blocked && prerequisiteHref(blocked)}
    {@const startNote = blocked ? reasonText(blocked) : defaultLaunch ? '' : 'Choose models in Configure run.'}
    {#if problem}<p class="problem" role="alert">{problem}</p>{/if}
    {#if !configuring}
      {#if defaultLaunch}
        <span class="note" id={`${fieldId}-preview`}>{launchFacts(defaultLaunch, options).slice(0, defaultLaunch.runnerId ? 3 : 2)
          .map(({ label, value }) => `${label}: ${value}`).join(' · ')}</span>
      {/if}
      <button class="primary" type="button" disabled={!defaultLaunch} aria-describedby={startNote ? `${fieldId}-start` : `${fieldId}-preview`}
        onclick={() => defaultLaunch && begin(defaultLaunch)}>Start run</button>
    {/if}
    <button bind:this={gear} class="gear" type="button" aria-label="Configure run" aria-expanded={configuring} onclick={toggleConfigure}>
      <svg aria-hidden="true" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="6"/><circle cx="12" cy="12" r="2.2"/><path stroke-width="2.6" stroke-linecap="butt" d="M12 3.4V6m0 12v2.6M3.4 12H6m12 0h2.6M5.92 5.92l1.84 1.84m8.48 8.48 1.84 1.84M5.92 18.08l1.84-1.84m8.48-8.48 1.84-1.84"/></svg>
    </button>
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
              {@const availability = modeAvailability(options, mode)}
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
        {#if workMode === 'byoc'}
          <div class="field">
            <label for={`${fieldId}-runner`}>BYOC runner</label>
            <select id={`${fieldId}-runner`} bind:value={runnerId}>
              {#each byocRunners as runner (runner.id)}
                <option value={runner.id} disabled={!runner.online || !runner.engineAvailable}>
                  {byocRunnerOptionLabel(runner)}
                </option>
              {/each}
            </select>
          </div>
        {/if}
        {#if !options.models.availability.available}<p class="note">{reasonText(options.models.availability.reasonCode)}</p>{/if}
        <div class="fields">
          <div class="field">
            <label for={`${fieldId}-planner`}>Planner model</label>
            <select id={`${fieldId}-planner`} bind:value={plannerId} onchange={() => { plannerEffort = ''; }}>
              {@render modelOptions(plannerModels)}
            </select>
          </div>
          <div class="field">
            <label for={`${fieldId}-merger`}>Merger model</label>
            <select id={`${fieldId}-merger`} bind:value={mergerId}>
              {#if workMode === 'github_managed'}<option value="auto">Auto (implementer fallback)</option>{/if}
              {@render modelOptions(mergerModels)}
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
                {@render modelOptions(implementers)}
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
  .problem, .configure, .metadata-notice { flex-basis: 100%; }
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
