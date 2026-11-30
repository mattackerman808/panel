<script lang="ts">
  import HomePage from './HomePage.svelte';
  let { active = false }: { active?: boolean } = $props();
</script>
<HomePage {active} detail />
