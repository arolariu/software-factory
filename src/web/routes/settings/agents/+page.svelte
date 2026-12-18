<script lang="ts">
  import AgentsPage from '../../../slices/agents/AgentsPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
</script>

<AgentsPage read={data.read} />
