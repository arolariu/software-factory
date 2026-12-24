<script lang="ts">
  import { page } from '$app/state';
  import { useShell } from '../shell/context.js';

  const shell = useShell();
</script>

<div class="sheet state-panel" role="alert">
  <h1>{page.error?.message ?? 'This view could not load.'}</h1>
  <button type="button" onclick={() => shell.navigate(location.href)}>Retry</button>
</div>
