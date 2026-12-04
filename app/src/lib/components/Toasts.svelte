<script lang="ts">
  import { toast } from '../stores/toast.svelte';
</script>

<div class="toast-stack" role="status" aria-live="polite">
  {#each toast.items as item (item.id)}
    <div class="toast show" class:error={item.kind === 'error'} class:leaving={item.leaving}>{item.text}</div>
  {/each}
</div>
