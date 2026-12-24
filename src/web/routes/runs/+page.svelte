<script lang="ts">
  import RunsPage from '../../slices/runs/RunsPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
</script>

<RunsPage read={data.read} />
