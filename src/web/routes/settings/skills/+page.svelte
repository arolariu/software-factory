<script lang="ts">
  import SkillsPage from '../../../slices/skills/SkillsPage.svelte';
  import type { PageProps } from './$types';

  const { data }: PageProps = $props();
</script>

<SkillsPage read={data.read} />
