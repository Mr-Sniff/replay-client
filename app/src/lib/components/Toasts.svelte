<script lang="ts">
  import { toast } from '../stores/toast.svelte';
</script>

<div class="toasts" aria-live="polite">
  {#each toast.items as item (item.id)}
    <div class="toast" class:error={item.kind === 'error'} role="status">{item.text}</div>
  {/each}
</div>
