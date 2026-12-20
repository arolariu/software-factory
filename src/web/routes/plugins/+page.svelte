<script lang="ts">
  import PluginsPage from '../../slices/plugins/PluginsPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
</script>

<PluginsPage read={data.read} />
