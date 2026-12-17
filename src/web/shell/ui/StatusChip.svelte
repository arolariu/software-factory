<script lang="ts">
  import type { Status } from './status-families.js';
  import { tooltip } from './tooltip.svelte.js';

  const { status, explain }: { status: Status; explain?: string | boolean } = $props();
  const explanation = $derived(typeof explain === 'string' ? explain : explain ? {
    decision: 'Waiting for your decision.', action: 'You need to take the indicated action.',
    waiting: 'Waiting for an external check or agent.', working: 'Work is in progress.',
    ready: 'Ready for the next step.', done: 'Work finished.', stopped: 'Work stopped.',
    failed: 'Inspect the recorded failure before retrying.', unknown: 'The status could not be verified.',
  }[status.family] : undefined);
</script>

<!-- svelte-ignore a11y_no_noninteractive_tabindex (Optional status help is keyboard accessible.) -->
<span class="status" data-family={status.family} tabindex={explanation ? 0 : undefined}
  {@attach explanation ? tooltip(explanation) : undefined}>{status.label}</span>
