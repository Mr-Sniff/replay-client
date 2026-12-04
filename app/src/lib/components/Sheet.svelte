<script lang="ts">
  import type { Snippet } from 'svelte';

  let {
    open,
    title = '',
    onclose,
    children,
  }: {
    open: boolean;
    title?: string;
    onclose: () => void;
    children: Snippet;
  } = $props();

  function key(event: KeyboardEvent): void {
    if (open && event.key === 'Escape') onclose();
  }
</script>

<svelte:window onkeydown={key} />

{#if open}
  <div class="sheet-wrap open" role="presentation">
    <button class="sheet-scrim" aria-label="Close" onclick={onclose}></button>
    <div class="sheet-panel" role="dialog" aria-modal="true" aria-label={title}>
      <div class="np-handle" aria-hidden="true"><span></span></div>
      {#if title}<h2 class="sort-title">{title}</h2>{/if}
      <div class="sheet-body">
        {@render children()}
      </div>
    </div>
  </div>
{/if}
