<script lang="ts">
  import { useShell } from '../../shell/context.js';
  import SettingsPage from '../../slices/settings/SettingsPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
  const shell = useShell();
</script>

<SettingsPage read={data.read} initialHash={shell.url.hash} onSignOut={shell.signOut} />
