<script lang="ts">
  const {
    heading = 'Sign in to open your control room',
    detail = 'Connect your GitHub account in Settings to view repositories, triage issues and pull requests, and supervise Copilot runs.',
  }: { heading?: string; detail?: string } = $props();
</script>

<section class="sheet signed-out" aria-label="Sign in required">
  <div class="copy">
    <h2 class="heading">{heading}</h2>
    <p class="muted">{detail}</p>
    <div class="actions">
      <a class="primary" href="/settings">Sign in in Settings</a>
    </div>
  </div>
  <dl class="capabilities">
    <div>
      <dt>Decisions first</dt>
      <dd>Approve plans, answer questions, and unblock checks in two clicks from any page.</dd>
    </div>
    <div>
      <dt>Measured runs</dt>
      <dd>Track pieces, review rounds, CI checks, models, and measured AI credits per PR.</dd>
    </div>
    <div>
      <dt>Your instance only</dt>
      <dd>All repository grants, Copilot sessions, and vault secrets stay scoped to your account.</dd>
    </div>
  </dl>
</section>

<style>
  .signed-out { display: grid; gap: var(--space-5); padding: var(--space-6); }
  .copy { display: grid; justify-items: start; gap: var(--space-3); }
  .heading { margin: 0; font-size: var(--text-section); font-weight: 700; line-height: 1.4; color: var(--ink); }
  .copy p { margin: 0; max-inline-size: 62ch; font-size: var(--text-roomy); line-height: 1.5; }
  .actions { display: flex; flex-wrap: wrap; gap: var(--space-3); padding-block-start: var(--space-1); }
  .capabilities {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 200px), 1fr));
    gap: var(--space-4);
    margin: 0;
    padding-block-start: var(--space-5);
    border-block-start: 1px solid var(--line);
  }
  dt { font-size: var(--text-label); font-weight: 700; color: var(--ink); }
  dd { margin: var(--space-1) 0 0; color: var(--muted); line-height: 1.45; }
</style>
