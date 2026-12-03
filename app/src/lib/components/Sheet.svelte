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
    children?: Snippet;
  } = $props();
</script>

<svelte:window
  onkeydown={(e) => {
    if (open && e.key === 'Escape') onclose();
  }}
/>

{#if open}
  <div class="scrim" role="presentation" onclick={onclose}></div>
  <div class="sheet" role="dialog" aria-modal="true" aria-label={title}>
    <div class="sheet-grip" aria-hidden="true"></div>
    {#if title}
      <div class="sheet-head">
        <h2>{title}</h2>
        <button class="icon-btn small" aria-label="Close" onclick={onclose}>
          <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18" /></svg>
        </button>
      </div>
    {/if}
    <div class="sheet-body">
      {@render children?.()}
    </div>
  </div>
{/if}
