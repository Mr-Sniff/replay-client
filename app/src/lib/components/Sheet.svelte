<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import type { Snippet } from 'svelte';
  import { registerBack } from '../stores/back.svelte';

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

  // Keep the sheet mounted for one exit animation after `open` turns false.
  let mounted = $state(false);
  let closing = $state(false);
  let timer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    if (open) {
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      mounted = true;
      closing = false;
      return;
    }
    if (!untrack(() => mounted) || untrack(() => closing)) return;
    closing = true;
    timer = setTimeout(() => {
      mounted = false;
      closing = false;
      timer = null;
    }, 240);
  });

  $effect(() => {
    if (!open) return;
    return registerBack(() => {
      onclose();
      return true;
    });
  });

  onDestroy(() => {
    if (timer) clearTimeout(timer);
  });

  function key(event: KeyboardEvent): void {
    if (open && event.key === 'Escape') onclose();
  }
</script>

<svelte:window onkeydown={key} />

{#if mounted}
  <div class="sheet-wrap" class:open={open && !closing} class:closing role="presentation">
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
