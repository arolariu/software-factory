<script lang="ts">
  import PageHeader from '../shell/PageHeader.svelte';
  import { runtimeInformation } from './runtime-information.js';
</script>

<div class="information-page">
  <PageHeader
    title="Information"
    context="Software Factory is designed around exactly three runtimes, each placing Copilot sessions on different compute and communicating through a different mechanism."
  />

  <div class="runtime-sections" aria-label="Software Factory runtimes">
    {#each runtimeInformation as runtime (runtime.name)}
      <section class="sheet roomy runtime" aria-labelledby={`runtime-${runtime.name.split(/[^a-z]+/i)[0]?.toLowerCase()}`}>
        <h2 id={`runtime-${runtime.name.split(/[^a-z]+/i)[0]?.toLowerCase()}`}>{runtime.name}</h2>
        <dl>
          <div>
            <dt>Repository support</dt>
            <dd>{runtime.repositorySupport}</dd>
          </div>
          <div>
            <dt>Recommended use</dt>
            <dd>{runtime.recommendedUse}</dd>
          </div>
          <div>
            <dt>Session creation</dt>
            <dd>{runtime.sessionCreation}</dd>
          </div>
          <div>
            <dt>Compute location</dt>
            <dd>{runtime.computeLocation}</dd>
          </div>
          <div>
            <dt>Communication</dt>
            <dd>{runtime.communication}</dd>
          </div>
        </dl>
      </section>
    {/each}
  </div>

  <section class="sheet roomy comparison" aria-labelledby="runtime-comparison">
    <h2 id="runtime-comparison">Runtime comparison</h2>
    <!-- svelte-ignore a11y_no_noninteractive_tabindex -->
    <div class="table-wrap" tabindex="0" role="region" aria-labelledby="runtime-comparison">
      <table>
        <thead>
          <tr>
            <th scope="col">Runtime</th>
            <th scope="col">Repository support</th>
            <th scope="col">Recommended task size</th>
            <th scope="col">Compute location</th>
            <th scope="col">Communication</th>
          </tr>
        </thead>
        <tbody>
          {#each runtimeInformation as runtime (runtime.name)}
            <tr>
              <th scope="row">{runtime.name}</th>
              <td>{runtime.repositorySupport}</td>
              <td>{runtime.recommendedUse}</td>
              <td>{runtime.computeLocation}</td>
              <td>{runtime.communication}</td>
            </tr>
          {/each}
        </tbody>
      </table>
    </div>
  </section>
</div>

<style>
  .information-page { display: grid; gap: var(--space-4); }
  .runtime-sections { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: var(--space-4); }
  .runtime, .comparison { min-inline-size: 0; padding: var(--space-5); overflow-wrap: anywhere; }
  h2 { margin: 0 0 var(--space-4); font-size: var(--text-section); line-height: 1.35; }
  dl { display: grid; gap: var(--space-4); margin: 0; }
  dl div { display: grid; gap: var(--space-1); }
  dt { color: var(--muted); font-size: var(--text-label); font-weight: 650; }
  dd { margin: 0; }
  .table-wrap { max-inline-size: 100%; overflow-x: auto; }
  table { inline-size: 100%; min-inline-size: 54rem; border-collapse: collapse; text-align: start; }
  th, td { padding: var(--space-3) var(--space-4); border-block-start: 1px solid var(--line); vertical-align: top; }
  thead th { border-block-start: 0; color: var(--muted); font-size: var(--text-label); }
  tbody th { min-inline-size: 10rem; color: var(--ink); }
  @media (max-width: 1100px) { .runtime-sections { grid-template-columns: 1fr; } }
  @media (max-width: 480px) {
    .runtime, .comparison { padding: var(--space-4); }
    th, td { padding-inline: var(--space-3); }
  }
</style>
