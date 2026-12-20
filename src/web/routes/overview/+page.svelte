<script lang="ts">
  import { useShell } from '../../shell/context.js';
  import OverviewPage from '../../slices/overview/OverviewPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
  const shell = useShell();
</script>

<OverviewPage read={data.read} connectionsCount={shell.connectionsCount} copilotCount={shell.copilotCount} />
