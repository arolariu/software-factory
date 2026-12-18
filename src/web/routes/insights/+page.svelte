<script lang="ts">
  import InsightsPage from '../../slices/insights/InsightsPage.svelte';
  import type { PageProps } from './$types';
  const { data }: PageProps = $props();
</script>

<InsightsPage read={data.read} />
