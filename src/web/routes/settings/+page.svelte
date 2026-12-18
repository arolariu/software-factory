<script lang="ts">
  import { useShell } from '../../shell/context.js';
  import SettingsPage from '../../slices/settings/SettingsPage.svelte';

  const shell = useShell();
</script>

<SettingsPage initialHash={shell.url.hash} onSignOut={shell.signOut} />
