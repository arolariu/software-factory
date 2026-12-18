<script lang="ts">
  import PullRequestsPage from '../../slices/pull-requests/PullRequestsPage.svelte';
  import type { PageProps } from './$types';
  const { data }: PageProps = $props();
</script>

<PullRequestsPage read={data.read} />
