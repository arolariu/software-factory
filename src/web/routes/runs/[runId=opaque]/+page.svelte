<script lang="ts">
  import RunDetailPage from '../../../slices/runs/RunDetailPage.svelte';
  import type { PageProps } from './$types';

  const { params }: PageProps = $props();
</script>

{#key params.runId}
  <RunDetailPage runId={params.runId} />
{/key}
