<script lang="ts">
  import BrainstormingPage from '../../../slices/issues/BrainstormingPage.svelte';
  import type { PageProps } from './$types';
  const { data }: PageProps = $props();
</script>

<BrainstormingPage read={data.read} />
