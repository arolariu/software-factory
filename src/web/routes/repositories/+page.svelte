<script lang="ts">
  import RepositoriesPage from '../../slices/repositories/RepositoriesPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
</script>

<RepositoriesPage read={data.read} />
