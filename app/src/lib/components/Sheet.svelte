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

  // Drag the handle/title down to close, like the handle suggests.
  let panel = $state<HTMLDivElement | null>(null);
  let dragY = $state(0);
  let dragging = $state(false);
  let dragStart = 0;
  let dragId: number | null = null;
  let lastY = 0;
  let lastT = 0;
  let velocity = 0;

  function dragDown(event: PointerEvent): void {
    if (!open || !event.isPrimary || event.button !== 0) return;
    dragId = event.pointerId;
    dragStart = lastY = event.clientY;
    lastT = performance.now();
    velocity = 0;
    dragging = true;
    dragY = 0;
    (event.currentTarget as HTMLElement).setPointerCapture?.(event.pointerId);
  }

  function dragMove(event: PointerEvent): void {
    if (!dragging || event.pointerId !== dragId) return;
    const now = performance.now();
    velocity = (event.clientY - lastY) / Math.max(1, now - lastT);
    lastY = event.clientY;
    lastT = now;
    dragY = Math.max(0, event.clientY - dragStart);
  }

  function dragEnd(event: PointerEvent): void {
    if (!dragging || event.pointerId !== dragId) return;
    dragging = false;
    dragId = null;
    const height = panel?.offsetHeight ?? 400;
    if (dragY > Math.min(120, height * 0.3) || (dragY > 24 && velocity > 0.6)) {
      onclose();
      // The exit animation starts from the dragged position.
      setTimeout(() => (dragY = 0), 260);
    } else {
      dragY = 0;
    }
  }

  function key(event: KeyboardEvent): void {
    if (open && event.key === 'Escape') onclose();
  }
</script>

<svelte:window onkeydown={key} />

{#if mounted}
  <div class="sheet-wrap" class:open={open && !closing} class:closing role="presentation">
    <button class="sheet-scrim" aria-label="Close" onclick={onclose}></button>
    <div
      class="sheet-panel"
      class:dragging
      role="dialog"
      aria-modal="true"
      aria-label={title}
      bind:this={panel}
      style:--sheet-drag={`${dragY}px`}
    >
      <div
        class="sheet-grab"
        role="presentation"
        onpointerdown={dragDown}
        onpointermove={dragMove}
        onpointerup={dragEnd}
        onpointercancel={dragEnd}
      >
        <div class="np-handle" aria-hidden="true"><span></span></div>
        {#if title}<h2 class="sort-title">{title}</h2>{/if}
      </div>
      <div class="sheet-body">
        {@render children()}
      </div>
    </div>
  </div>
{/if}
