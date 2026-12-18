<script lang="ts">
  import ActiveSessionsPage from '../../slices/tasks/ActiveSessionsPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
</script>

<ActiveSessionsPage read={data.read} />
