<script lang="ts">
  import RunDetailPage from '../../../slices/runs/RunDetailPage.svelte';
  import type { PageProps } from './$types';

  const { data, params }: PageProps = $props();
</script>

{#key params.runId}
  <RunDetailPage runId={params.runId} read={data.read} />
{/key}
