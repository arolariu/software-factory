<script lang="ts">
  import McpServersPage from '../../../slices/mcp-servers/McpServersPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
</script>

<McpServersPage read={data.read} />
