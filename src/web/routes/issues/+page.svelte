<script lang="ts">
  import IssuesPage from '../../slices/issues/IssuesPage.svelte';
  import type { PageProps } from './$types';
  const { data }: PageProps = $props();
</script>

<IssuesPage read={data.read} />
