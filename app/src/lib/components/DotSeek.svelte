<script lang="ts">
  /**
   * The dotted seek bar (the same look as Now playing on the phone): drag or click to seek,
   * arrow keys move 5 s, Home/End jump to the ends.
   */
  import { ReplayPlayer } from '../native/player';
  import { friendlyError } from '../api/subsonic';
  import { toast } from '../stores/toast.svelte';
  import { clock } from '../format';

  let {
    position,
    duration,
    dots = 48,
  }: { position: number; duration: number; dots?: number } = $props();

  const lit = $derived(duration ? Math.round((position / duration) * dots) : 0);

  function seekTo(positionMs: number): void {
    void ReplayPlayer.seekTo({ positionMs: Math.round(Math.max(0, Math.min(duration, positionMs))) }).catch(
      (err) => toast.error(friendlyError(err)),
    );
  }

  function down(event: PointerEvent): void {
    if (!duration) return;
    const el = event.currentTarget as HTMLElement;
    event.preventDefault();
    const rect = el.getBoundingClientRect();
    const at = (clientX: number): number =>
      Math.max(0, Math.min(1, (clientX - rect.left) / rect.width)) * duration;
    const move = (ev: PointerEvent): void => seekTo(at(ev.clientX));
    const up = (): void => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
    };
    seekTo(at(event.clientX));
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }

  function key(event: KeyboardEvent): void {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    event.stopPropagation();
    if (event.key === 'Home') seekTo(0);
    else if (event.key === 'End') seekTo(duration);
    else seekTo(position + (event.key === 'ArrowRight' ? 5000 : -5000));
  }
</script>

<div
  class="seek dot-seek"
  role="slider"
  tabindex="0"
  aria-label="Seek"
  aria-valuemin="0"
  aria-valuemax={duration}
  aria-valuenow={Math.round(position)}
  aria-valuetext={`${clock(position)} of ${clock(duration)}`}
  onpointerdown={down}
  onkeydown={key}
>
  <span class="pdotbar" aria-hidden="true">
    {#each Array(dots) as _, i (i)}
      <span class="pdot" class:on={i < lit}></span>
    {/each}
  </span>
</div>
