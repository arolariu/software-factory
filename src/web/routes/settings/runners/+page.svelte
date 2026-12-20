<script lang="ts">
  import RunnersPage from '../../../slices/runners/RunnersPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
</script>

<RunnersPage read={data.read} />
