<script lang="ts">
  import { useShell } from '../../shell/context.js';
  import PlaceholderPage from '../../shell/layout/PlaceholderPage.svelte';
  import { narrowed } from '../../shell/routing/routes.js';

  const shell = useShell();
</script>

<PlaceholderPage hrefs={{
  overview: narrowed('/overview', shell.scope),
  runs: narrowed('/runs', shell.scope),
  issues: narrowed('/issues', shell.scope),
}} />
