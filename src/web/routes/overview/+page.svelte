<script lang="ts">
  import { useShell } from '../../shell/context.js';
  import OverviewPage from '../../slices/overview/OverviewPage.svelte';

  const shell = useShell();
</script>

<OverviewPage connectionsCount={shell.connectionsCount} copilotCount={shell.copilotCount} />
