<script lang="ts">
  import { tick } from 'svelte';
  import Sheet from './Sheet.svelte';
  import SongMenuActions from './SongMenuActions.svelte';
  import { songMenu } from '../stores/song-menu.svelte';
  import { isDesktop } from '../desktop';

  const song = $derived(songMenu.song);

  let panel = $state<HTMLDivElement | null>(null);
  let left = $state(0);
  let top = $state(0);
  let placed = $state(false);

  /** Keep the popover inside the window, flipping above/left of the anchor when needed. */
  function place(): void {
    if (!panel) return;
    const anchor = songMenu.anchor;
    const rect = panel.getBoundingClientRect();
    const margin = 8;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    const ax = anchor?.x ?? vw / 2;
    const ay = anchor?.y ?? vh / 3;
    let x = ax;
    let y = ay;
    if (x + rect.width > vw - margin) x = ax - rect.width;
    if (y + rect.height > vh - margin) y = ay - rect.height;
    x = Math.max(margin, Math.min(x, vw - rect.width - margin));
    y = Math.max(margin, Math.min(y, vh - rect.height - margin));
    left = Math.round(x);
    top = Math.round(y);
    placed = true;
  }

  $effect(() => {
    if (!isDesktop || !song) {
      placed = false;
      return;
    }
    // Track the anchor too, so re-opening at a new pointer position moves the menu.
    void songMenu.anchor;
    // Runs after the panel is in the DOM: measure, then place. Focusing the first row keeps the
    // menu keyboard-navigable straight from a right-click or Shift+F10.
    const frame = requestAnimationFrame(() => {
      place();
      // Wait for the ready class, or a hidden element cannot take focus.
      void tick().then(() => {
        if (!songMenu.song) return;
        panel
          ?.querySelector<HTMLElement>('[role="menuitem"]:not([disabled])')
          ?.focus({ preventScroll: true });
      });
    });
    return () => cancelAnimationFrame(frame);
  });

  $effect(() => {
    if (!isDesktop || !song) return;
    const outside = (event: PointerEvent): void => {
      if (panel?.contains(event.target as Node)) return;
      songMenu.close();
    };
    const away = (): void => songMenu.close();
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', away, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('scroll', away, true);
    };
  });

  function keydown(event: KeyboardEvent): void {
    if (!isDesktop || !song) return;
    if (event.key === 'Escape') {
      event.preventDefault();
      songMenu.close();
      return;
    }
    if (
      event.key !== 'ArrowDown' &&
      event.key !== 'ArrowUp' &&
      event.key !== 'Home' &&
      event.key !== 'End'
    ) {
      return;
    }
    const items = Array.from(panel?.querySelectorAll<HTMLElement>('button:not([disabled])') ?? []);
    if (!items.length) return;
    event.preventDefault();
    const at = items.indexOf(document.activeElement as HTMLElement);
    let next = 0;
    if (event.key === 'ArrowDown') next = at < 0 ? 0 : (at + 1) % items.length;
    else if (event.key === 'ArrowUp') next = at <= 0 ? items.length - 1 : at - 1;
    else if (event.key === 'End') next = items.length - 1;
    items[next]?.focus({ preventScroll: true });
  }

  function resized(): void {
    if (isDesktop && song && panel) place();
  }
</script>

<svelte:window onkeydown={keydown} onblur={() => isDesktop && songMenu.close()} onresize={resized} />

{#if isDesktop}
  {#if song}
    <div
      class="song-menu"
      class:ready={placed}
      role="menu"
      aria-label="Song actions"
      bind:this={panel}
      style:left={`${left}px`}
      style:top={`${top}px`}
    >
      <SongMenuActions {song} variant="popover" />
    </div>
  {/if}
{:else}
  <Sheet open={Boolean(song)} title={song?.title ?? ''} onclose={() => songMenu.close()}>
    {#if song}
      <SongMenuActions {song} variant="sheet" />
    {/if}
  </Sheet>
{/if}
