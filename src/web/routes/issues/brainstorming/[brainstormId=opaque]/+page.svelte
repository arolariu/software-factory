<script lang="ts">
  import BrainstormPage from '../../../../slices/issues/BrainstormPage.svelte';
  import type { PageProps } from './$types';
  const { data, params }: PageProps = $props();
</script>

{#key params.brainstormId}
  <BrainstormPage read={data.read} />
{/key}
