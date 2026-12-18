<script lang="ts">
  import WorkbenchPage from '../../../../slices/workbench/WorkbenchPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
</script>

<WorkbenchPage connectionId={data.connectionId} kind={data.kind} read={data.read} />
