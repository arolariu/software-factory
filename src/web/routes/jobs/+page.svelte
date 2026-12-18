<script lang="ts">
  import JobsPage from '../../slices/jobs/JobsPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
</script>

<JobsPage read={data.read} />
