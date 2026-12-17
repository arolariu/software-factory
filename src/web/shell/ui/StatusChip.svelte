<script lang="ts">
  import type { Status } from './status-families.js';

  const { status }: { status: Status } = $props();
</script>

<span class="status" data-family={status.family}>{status.label}</span>
