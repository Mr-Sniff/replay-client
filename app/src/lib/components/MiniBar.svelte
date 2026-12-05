<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { ReplayPlayer } from '../native/player';
  import { player } from '../stores/player.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import Cover from './Cover.svelte';
  import Icon from './Icon.svelte';

  type Direction = 'next' | 'prev';

  interface MiniLayer {
    key: string;
    url: string;
    title: string;
    artist: string;
    leaving: boolean;
    exit: Direction | 'fade' | null;
    enter: Direction | 'fade' | null;
    fromX: number;
    fromOpacity: number;
  }

  const current = $derived(player.state.current);
  const cast = $derived(player.state.cast);
  const pct = $derived(player.progress * 100);
  const canNext = $derived(
    player.state.index >= 0 &&
      (player.queue.items.length === 0 ||
        player.state.index + 1 < player.queue.items.length ||
        player.state.repeat === 'all'),
  );
  const canPrevious = $derived(player.state.index > 0);

  let layers = $state<MiniLayer[]>([]);
  let stageEl = $state<HTMLSpanElement | null>(null);
  let seq = 0;
  let lastId = '';
  let timer: ReturnType<typeof setTimeout> | null = null;
  let settleTimer: ReturnType<typeof setTimeout> | null = null;

  let dragX = $state(0);
  let dragging = $state(false);
  let settling = $state(false);
  let pendingSwipe: { dir: Direction; fromX: number } | null = null;

  const LOCK_DISTANCE = 10;
  const THRESHOLD_RATIO = 0.3;
  const FLICK_VELOCITY = 0.5;
  const SPRING_MS = 220;
  const SWIPE_MS = 260;

  function stageWidth(): number {
    return stageEl?.clientWidth || 320;
  }

  function scheduleCleanup(ms: number): void {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      layers = layers.filter((layer) => !layer.leaving);
      timer = null;
    }, ms);
  }

  function makeLayer(track: NonNullable<typeof current>, enter: MiniLayer['enter']): MiniLayer {
    seq += 1;
    return {
      key: `${track.id}:${seq}`,
      url: track.coverUrl ?? '',
      title: track.title,
      artist: track.artist,
      leaving: false,
      exit: null,
      enter,
      fromX: 0,
      fromOpacity: 1,
    };
  }

  $effect(() => {
    const track = current;
    if (!track) {
      lastId = '';
      layers = [];
      pendingSwipe = null;
      return;
    }
    const url = track.coverUrl ?? '';
    if (track.id === lastId) {
      const at = untrack(() => layers.findIndex((layer) => !layer.leaving));
      if (at >= 0 && untrack(() => layers[at]?.url) !== url) {
        layers = layers.map((layer, index) => (index === at ? { ...layer, url } : layer));
      }
      return;
    }

    const pending = pendingSwipe;
    pendingSwipe = null;
    const oldLayers = untrack(() => layers);
    if (pending) {
      // A swipe already animated the old block out; bring the new one in from the opposite side.
      const leaving = oldLayers.map((layer) =>
        layer.leaving
          ? layer
          : {
              ...layer,
              leaving: true,
              enter: null,
              exit: pending.dir,
              fromX: pending.fromX,
              fromOpacity: 1,
            },
      );
      layers = [...leaving, makeLayer(track, pending.dir)];
      scheduleCleanup(SWIPE_MS + 340);
    } else {
      const leaving = oldLayers.map((layer) =>
        layer.leaving ? layer : { ...layer, leaving: true, enter: null, exit: 'fade' as const },
      );
      layers = [...leaving, makeLayer(track, 'fade')];
      scheduleCleanup(300);
    }
    lastId = track.id;
  });

  onDestroy(() => {
    if (timer) clearTimeout(timer);
    if (settleTimer) clearTimeout(settleTimer);
    stopTracking();
  });

  async function toggle(): Promise<void> {
    try {
      await ReplayPlayer.toggle();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  function openNowPlaying(event: MouseEvent): void {
    if (performance.now() <= suppressClickUntil) {
      event.preventDefault();
      event.stopPropagation();
      return;
    }
    ui.openNowPlaying();
  }

  /* ---------- swipe ---------- */

  let pointerId: number | null = null;
  let startX = 0;
  let startY = 0;
  let lastX = 0;
  let lastT = 0;
  let velocity = 0;
  let axis: 'pending' | 'horizontal' | 'vertical' = 'pending';
  let suppressClickUntil = 0;

  function allowed(dir: Direction): boolean {
    return dir === 'next' ? canNext : canPrevious;
  }

  /** Resist a swipe toward a boundary instead of sliding the whole way out. */
  function rubberBand(dx: number): number {
    if (allowed(dx < 0 ? 'next' : 'prev')) return dx;
    return Math.sign(dx) * Math.min(48, Math.abs(dx) * 0.35);
  }

  function springBack(): void {
    dragging = false;
    settling = true;
    dragX = 0;
    if (settleTimer) clearTimeout(settleTimer);
    settleTimer = setTimeout(() => {
      settling = false;
      settleTimer = null;
    }, SPRING_MS + 30);
  }

  function vibrate(): void {
    try {
      navigator.vibrate?.(10);
    } catch {
      // best effort
    }
  }

  function startTracking(): void {
    window.addEventListener('pointermove', move, { passive: false });
    window.addEventListener('pointerup', up);
    window.addEventListener('pointercancel', cancel);
  }

  function stopTracking(): void {
    window.removeEventListener('pointermove', move);
    window.removeEventListener('pointerup', up);
    window.removeEventListener('pointercancel', cancel);
  }

  function down(event: PointerEvent): void {
    if (pointerId !== null || !event.isPrimary || event.button !== 0) return;
    if (settleTimer) {
      clearTimeout(settleTimer);
      settleTimer = null;
    }
    settling = false;
    dragging = false;
    dragX = 0;
    pointerId = event.pointerId;
    startX = event.clientX;
    startY = event.clientY;
    lastX = startX;
    lastT = performance.now();
    velocity = 0;
    axis = 'pending';
    startTracking();
  }

  function move(event: PointerEvent): void {
    if (pointerId === null || event.pointerId !== pointerId) return;
    const mx = event.clientX - startX;
    const my = event.clientY - startY;

    if (axis === 'pending') {
      if (Math.abs(mx) > LOCK_DISTANCE && Math.abs(mx) > Math.abs(my) * 1.5) {
        axis = 'horizontal';
        dragging = true;
      } else if (Math.abs(my) > LOCK_DISTANCE) {
        axis = 'vertical';
        return;
      } else {
        return;
      }
    }
    if (axis !== 'horizontal') return;

    if (event.cancelable) event.preventDefault();
    const now = performance.now();
    const dt = Math.max(1, now - lastT);
    velocity = (event.clientX - lastX) / dt;
    lastX = event.clientX;
    lastT = now;
    dragX = rubberBand(mx);
  }

  function commit(dir: Direction): void {
    const fromX = dragX;
    const fromOpacity = Math.max(0.4, 1 - Math.min(Math.abs(fromX) / stageWidth(), 0.35));
    dragging = false;
    settling = false;
    dragX = 0;
    pendingSwipe = { dir, fromX };
    layers = layers.map((layer) =>
      layer.leaving
        ? layer
        : { ...layer, leaving: true, enter: null, exit: dir, fromX, fromOpacity },
    );
    vibrate();

    const before = player.state.current?.id;
    const action = dir === 'next' ? player.next() : player.previous(true);
    void action
      .then(() => {
        // The bridge may resolve just before its state event arrives.
        setTimeout(() => {
          if (player.state.current?.id === before) restore(1);
        }, 80);
      })
      .catch((err) => {
        pendingSwipe = null;
        restore(0);
        toast.error(friendlyError(err));
      });
  }

  /** No track change happened (the queue is elsewhere): bring the current block back. */
  function restore(direction: 0 | 1): void {
    const track = player.state.current;
    if (!track) {
      layers = [];
      lastId = '';
      return;
    }
    pendingSwipe = null;
    seq += 1;
    layers = [
      {
        key: `${track.id}:${seq}`,
        url: track.coverUrl ?? '',
        title: track.title,
        artist: track.artist,
        leaving: false,
        exit: null,
        enter: direction ? 'fade' : null,
        fromX: 0,
        fromOpacity: 1,
      },
    ];
    lastId = track.id;
    scheduleCleanup(300);
  }

  function finish(trigger: boolean): void {
    if (axis === 'horizontal') {
      suppressClickUntil = performance.now() + 350;
      const dx = dragX;
      const dir: Direction = dx < 0 ? 'next' : 'prev';
      const flick = Math.abs(velocity) > FLICK_VELOCITY && Math.sign(velocity) === Math.sign(dx);
      const past = Math.abs(dx) >= stageWidth() * THRESHOLD_RATIO;
      if (trigger && allowed(dir) && (past || (flick && Math.abs(dx) > LOCK_DISTANCE))) {
        commit(dir);
      } else {
        springBack();
      }
    } else {
      dragX = 0;
      dragging = false;
    }
    pointerId = null;
    axis = 'pending';
    stopTracking();
  }

  function up(event: PointerEvent): void {
    if (pointerId === null || event.pointerId !== pointerId) return;
    finish(true);
  }

  function cancel(event: PointerEvent): void {
    if (pointerId === null || event.pointerId !== pointerId) return;
    finish(false);
  }
</script>

{#if current}
  <div class="mini">
    <button
      class="mini-open"
      aria-label={`Open now playing: ${current.title} by ${current.artist}`}
      onpointerdown={down}
      onclick={openNowPlaying}
    >
      <span class="mini-stage" bind:this={stageEl}>
        {#each layers as layer (layer.key)}
          <span
            class="mini-layer"
            class:leaving={layer.leaving}
            class:exit-next={layer.exit === 'next'}
            class:exit-prev={layer.exit === 'prev'}
            class:exit-fade={layer.exit === 'fade'}
            class:enter-next={layer.enter === 'next'}
            class:enter-prev={layer.enter === 'prev'}
            class:enter-fade={layer.enter === 'fade'}
            class:dragging={!layer.leaving && dragging}
            class:spring={!layer.leaving && settling}
            aria-hidden={layer.leaving || undefined}
            style:--from-x={layer.exit ? `${layer.fromX}px` : undefined}
            style:--from-o={layer.exit ? String(layer.fromOpacity) : undefined}
            style:transform={!layer.leaving && (dragging || settling)
              ? `translate3d(${dragX}px, 0, 0)`
              : undefined}
            style:opacity={!layer.leaving && (dragging || settling)
              ? String(Math.max(0.4, 1 - Math.min(Math.abs(dragX) / stageWidth(), 0.35)))
              : undefined}
          >
            <span class="mini-art">
              <Cover url={layer.url} alt="" />
            </span>
            <span class="mini-text">
              <span class="mini-title">{layer.title}</span>
              <span class="mini-artist" class:mini-cast={cast?.active}>
                {#if cast?.active}
                  <Icon name="cast" size={9} /><span>Playing on {cast?.deviceName}</span>
                {:else}
                  {layer.artist}
                {/if}
              </span>
            </span>
          </span>
        {/each}
      </span>
    </button>
    <button
      class="mini-play"
      aria-label={player.state.playing ? `Pause ${current.title}` : `Play ${current.title}`}
      onclick={toggle}
    >
      <Icon name={player.state.playing ? 'pause' : 'play'} size={18} />
    </button>
    <div class="mini-progress" aria-hidden="true"><i style={`width:${pct.toFixed(2)}%`}></i></div>
  </div>
{/if}
