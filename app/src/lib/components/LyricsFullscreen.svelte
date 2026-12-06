<script lang="ts">
  import { onMount } from 'svelte';
  // Inter for the full-screen lyrics and Anton for the poster style (bundled, work offline).
  import '@fontsource-variable/inter/wght.css';
  import '@fontsource/anton/400.css';
  import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core';
  import type { StructuredLyrics } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { player } from '../stores/player.svelte';
  import { ReplayPlayer } from '../native/player';
  import { settings } from '../stores/settings.svelte';
  import { registerBack } from '../stores/back.svelte';
  import { toast } from '../stores/toast.svelte';
  import { energy } from '../energy';
  import { atLightness, mix, rgbToHex } from '../color';
  import Icon from './Icon.svelte';

  let {
    lyrics,
    loading = false,
    onclose,
  }: {
    lyrics: StructuredLyrics | null;
    loading?: boolean;
    onclose: () => void;
  } = $props();

  interface TimedWord {
    text: string;
    at: number;
  }
  interface TimedLine {
    index: number;
    start: number;
    text: string;
    words: TimedWord[];
  }

  let closing = $state(false);
  /** Bumped when the app returns to the foreground: re-creates the text block so it repaints. */
  let paintKey = $state(0);
  let controls = $state(false);
  let posMs = $state(player.state.positionMs);
  let anchorMs = player.state.positionMs;
  let anchorAt = performance.now();
  let raf = 0;
  /* Plain object on purpose: written while deriving the view, never a reactive source. */
  const revealed = { index: -1, count: 0 };
  let hideTimer: ReturnType<typeof setTimeout> | null = null;
  let closeTimer: ReturnType<typeof setTimeout> | null = null;

  const currentTrack = $derived(player.state.current);
  const trackLabel = $derived.by(() => {
    const track = currentTrack;
    if (!track) return '';
    return track.artist ? `${track.title} · ${track.artist}` : track.title;
  });

  // One line, with the moment each of its words should appear. Windows come from the gap to the
  // next timed line; the last line holds for four seconds.
  const timed = $derived.by<TimedLine[]>(() => {
    const entry = lyrics;
    if (!entry || !entry.synced) return [];
    const offset = entry.offset ?? 0;
    const starts = entry.line.map((line) =>
      line.start === undefined ? undefined : line.start + offset,
    );
    const lines: TimedLine[] = [];
    entry.line.forEach((line, index) => {
      const start = starts[index];
      if (start === undefined) return;
      let next: number | undefined;
      for (let i = index + 1; i < starts.length; i += 1) {
        const candidate = starts[i];
        if (candidate !== undefined) {
          next = candidate;
          break;
        }
      }
      const windowMs = next !== undefined && next > start ? next - start : 4000;
      const text = line.value.trim();
      // Replay word sync: real per-word times from the server.
      if (line.words?.length) {
        lines.push({
          index,
          start,
          text,
          words: line.words.map((word) => ({ text: word.text, at: word.start + offset })),
        });
        return;
      }
      const parts = text ? text.split(/\s+/) : [];
      const weights = parts.map((word) => word.length + 2);
      const total = weights.reduce((sum, weight) => sum + weight, 0) || 1;
      // Most of the gap, but short lines should not crawl: cap the average word at 0.45 s.
      const span = Math.min(windowMs * 0.75, parts.length * 450);
      let acc = 0;
      const words = parts.map((word, i) => {
        const at = start + (span * acc) / total;
        acc += weights[i] ?? 0;
        return { text: word, at };
      });
      lines.push({ index, start, text, words });
    });
    return lines;
  });

  // Fully derived from the interpolated position: seeks and skips land on the right line at once.
  const view = $derived.by(() => {
    const t = posMs;
    let line: TimedLine | null = null;
    for (const candidate of timed) {
      if (candidate.start <= t) line = candidate;
    }
    if (!line || !line.text) return null;
    let due = 0;
    while (due < line.words.length && t >= line.words[due].at) due += 1;
    // Once shown, a word stays until the line changes (the position estimate can wobble back).
    const shown = line.index === revealed.index ? Math.max(revealed.count, due) : due;
    revealed.index = line.index;
    revealed.count = shown;
    return {
      index: line.index,
      top: 32 + lineOffset(line.index),
      words: line.words.map((word, i) => ({ text: word.text, shown: i < shown })),
    };
  });

  interface PosterFrame {
    /** Per-word sung state when the line has real word times (Replay word sync). */
    words?: { text: string; sung: boolean }[] | null;
    text: string;
    lineIndex: number;
    textIndex: number;
    gap: boolean;
    key: string;
  }

  /** A lyric line only counts for timing/shading when it has words (not an instrumental mark). */
  function meaningful(text: string): boolean {
    const value = text.trim();
    return value !== '' && value !== '♪';
  }

  function isShortLine(text: string): boolean {
    const value = text.trim();
    if (value.length > 14) return false;
    return value.split(/\s+/).filter(Boolean).length <= 3;
  }

  const posterMode = $derived(settings.s.lyricsStyle === 'poster');
  /** Poster needs timed lines; plain lyrics keep the Classic rendering. */
  const posterActive = $derived(posterMode && !!lyrics?.synced);
  const still = $derived(reducedMotion());

  // Poster shows the whole current line, switching on the same starts `timed` already uses.
  const poster = $derived.by<PosterFrame | null>(() => {
    if (!posterActive) return null;
    const t = posMs;
    let idx = -1;
    for (let i = 0; i < timed.length; i += 1) {
      if (timed[i].start <= t) idx = i;
    }
    if (idx < 0) return { text: '', lineIndex: -1, textIndex: 0, gap: true, key: 'gap-0' };
    let textIndex = 0;
    for (let i = 0; i <= idx; i += 1) {
      if (meaningful(timed[i].text)) textIndex += 1;
    }
    const line = timed[idx];
    const gap = !meaningful(line.text);
    // With real word times the whole line stays up and each word fills in as it is sung.
    const wordTimed = !gap && !!lyrics?.line[line.index]?.words?.length;
    return {
      words: wordTimed ? line.words.map((word) => ({ text: word.text, sung: t >= word.at })) : null,
      text: gap ? '' : line.text,
      lineIndex: line.index,
      textIndex,
      gap,
      key: gap ? `gap-${line.index}` : `line-${line.index}`,
    };
  });

  /** Deep and pale shades of the current accent, or the burgundy/cream fallback. */
  function readAccentHex(): string | null {
    try {
      const raw = getComputedStyle(document.documentElement).getPropertyValue('--tint-1').trim();
      const hex = raw.match(/^#([0-9a-f]{6})$/i);
      if (hex) return `#${hex[1]}`;
      const rgb = raw.match(/rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/i);
      if (rgb) return rgbToHex([Number(rgb[1]), Number(rgb[2]), Number(rgb[3])]);
    } catch {
      // fall through to the fallback colours
    }
    return null;
  }

  let accentHex = $state<string | null>(
    typeof document === 'undefined' ? null : readAccentHex(),
  );
  const posterDeep = $derived(accentHex ? atLightness(accentHex, 0.18, 0.4) : '#4a0a0a');
  const posterPale = $derived(
    accentHex ? mix(atLightness(accentHex, 0.9, 0.3), '#f3dcae', 0.35) : '#f3dcae',
  );
  const posterLight = $derived(poster ? poster.textIndex % 2 === 1 : false);
  const posterBg = $derived(posterLight ? posterPale : posterDeep);
  const posterInk = $derived(posterLight ? posterDeep : posterPale);
  const posterVars = $derived(
    posterActive
      ? `--lyr-bg:${posterBg};--lyr-ink:${posterInk};--lyr-muted:color-mix(in srgb, ${posterInk} 62%, transparent);`
      : '',
  );

  let viewportW = $state(typeof window === 'undefined' ? 400 : window.innerWidth);
  let viewportH = $state(typeof window === 'undefined' ? 800 : window.innerHeight);
  let fontTick = $state(0);
  const fitCache = new Map<string, number>();
  let fitCanvas: HTMLCanvasElement | null = null;

  /** Pixel size that fills ~85 % of the width with uppercase Anton, without wrapping. */
  function fitShortLine(text: string, width: number, height: number): number {
    const key = `${width}x${height}:${text}`;
    const cached = fitCache.get(key);
    if (cached !== undefined) return cached;
    const fallback = Math.min(220, Math.round(width * 0.55), Math.round(height * 0.5));
    const target = width * 0.85;
    let size = fallback;
    try {
      if (!fitCanvas) fitCanvas = document.createElement('canvas');
      const ctx = fitCanvas.getContext('2d');
      if (ctx) {
        const upper = text.toUpperCase();
        ctx.font = '400 100px Anton, sans-serif';
        const at100 = ctx.measureText(upper).width;
        if (at100 > 0) {
          size = Math.floor((100 * target) / at100);
          for (let i = 0; i < 14 && size > 12; i += 1) {
            ctx.font = `400 ${size}px Anton, sans-serif`;
            if (ctx.measureText(upper).width <= target) break;
            size = Math.floor(size * 0.95);
          }
          size = Math.max(12, Math.min(size, Math.round(width * 0.62), Math.round(height * 0.5)));
        }
      }
    } catch {
      size = fallback;
    }
    fitCache.set(key, size);
    if (fitCache.size > 240) fitCache.clear();
    return size;
  }

  const posterSize = $derived.by(() => {
    const frame = poster;
    void fontTick;
    if (!posterActive || !frame || frame.gap || !frame.text) return 0;
    if (!isShortLine(frame.text)) return 0;
    return fitShortLine(frame.text, viewportW, viewportH);
  });

  /** Deterministic 0..8 % jump so consecutive lines do not sit on the same baseline. */
  function lineOffset(index: number): number {
    let hash = Math.imul(index + 1, 2654435761) >>> 0;
    hash ^= hash >>> 15;
    return ((hash % 1000) / 1000) * 8;
  }

  $effect(() => {
    anchorMs = player.state.positionMs;
    anchorAt = performance.now();
    if (!player.state.playing) posMs = anchorMs;
  });

  $effect(() => registerBack(() => {
    requestClose();
    return true;
  }));

  onMount(() => {
    energy.lyricsOpen();
    // 20 updates a second is plenty for word timing and lets the display idle between words.
    const tick = (): void => {
      energy.lyricsTick();
      const base = player.state.playing
        ? anchorMs + performance.now() - anchorAt
        : anchorMs;
      // A state update can land slightly behind the estimate; small backward steps are ignored
      // so the view never rewinds. Real seeks (> 1.5 s) still jump.
      const back = posMs - base;
      if (!player.state.playing || back <= 0 || back > 1500) posMs = Math.max(0, base);
      raf = window.setTimeout(tick, 50);
    };
    raf = window.setTimeout(tick, 50);

    // Back from the background: take a fresh position from the player (events may have been held
    // while the WebView was paused), restart the loop and redraw the text block.
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible' || closing) return;
      window.clearTimeout(raf);
      raf = window.setTimeout(tick, 50);
      paintKey += 1;
      void ReplayPlayer.getState()
        .then((state) => {
          player.state = state;
          anchorMs = state.positionMs;
          anchorAt = performance.now();
          posMs = Math.max(0, state.positionMs);
        })
        .catch(() => {});
    };
    document.addEventListener('visibilitychange', onVisible);
    window.addEventListener('focus', onVisible);

    const onResize = (): void => {
      viewportW = window.innerWidth;
      viewportH = window.innerHeight;
    };
    window.addEventListener('resize', onResize);

    // Anton may land after the first frame; re-fit the short poster line once it does.
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    fonts
      ?.load('400 16px Anton')
      .then(() => {
        fitCache.clear();
        fontTick += 1;
      })
      .catch(() => {});

    // The tint eases to each cover over ~600 ms; re-read it after the transition settles.
    let accentTimer: ReturnType<typeof setTimeout> | null = null;
    const observer = new MutationObserver(() => {
      if (accentTimer) clearTimeout(accentTimer);
      accentTimer = setTimeout(() => {
        accentHex = readAccentHex();
        accentTimer = null;
      }, 700);
    });
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['style'] });

    const native = Capacitor.isNativePlatform();
    return () => {
      document.removeEventListener('visibilitychange', onVisible);
      window.removeEventListener('focus', onVisible);
      window.removeEventListener('resize', onResize);
      observer.disconnect();
      if (accentTimer) clearTimeout(accentTimer);
      if (native) void SystemBars.setStyle({ style: SystemBarsStyle.Dark }).catch(() => {});
      window.clearTimeout(raf);
      if (hideTimer) clearTimeout(hideTimer);
      if (closeTimer) clearTimeout(closeTimer);
      energy.lyricsClosed();
    };
  });

  const accent = $derived(settings.s.lyricsAccent);

  /** True when the page behind the status bar is light, so the bar icons must be dark. */
  function lightPage(): boolean {
    if (!accent) return true;
    const ink = getComputedStyle(document.documentElement).getPropertyValue('--on-tint').trim();
    const m = ink.match(/^#([0-9a-f]{6})$/i);
    if (!m) return false;
    const n = parseInt(m[1], 16);
    return ((n >> 16) * 0.299 + ((n >> 8) & 255) * 0.587 + (n & 255) * 0.114) / 255 < 0.5;
  }

  // Status/navigation icons follow the page: dark on light, light on dark; back to light on close.
  $effect(() => {
    void accent;
    void player.state.current?.id;
    void posterActive;
    void posterLight;
    if (!Capacitor.isNativePlatform()) return;
    const light = posterActive ? posterLight : lightPage();
    const apply = (): void => {
      void SystemBars.setStyle({ style: light ? SystemBarsStyle.Light : SystemBarsStyle.Dark }).catch(() => {});
    };
    apply();
    // The accent eases to a new song's colour over ~600 ms; poster shades swap per line.
    if (posterActive) return;
    const later = setTimeout(apply, 700);
    return () => clearTimeout(later);
  });

  function toggleAccent(): void {
    if (controls) armHide();
    void settings.patch({ lyricsAccent: !accent });
  }

  function toggleStyle(): void {
    if (controls) armHide();
    void settings.patch({ lyricsStyle: posterMode ? 'classic' : 'poster' });
  }

  function reducedMotion(): boolean {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }

  function requestClose(): void {
    if (closing) return;
    closing = true;
    window.clearTimeout(raf);
    if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
    closeTimer = setTimeout(() => onclose(), reducedMotion() ? 0 : 220);
  }

  function armHide(): void {
    if (hideTimer) clearTimeout(hideTimer);
    hideTimer = setTimeout(() => {
      controls = false;
      hideTimer = null;
    }, 3000);
  }

  function toggleControls(): void {
    controls = !controls;
    if (controls) armHide();
    else if (hideTimer) {
      clearTimeout(hideTimer);
      hideTimer = null;
    }
  }

  async function togglePlay(): Promise<void> {
    if (controls) armHide();
    try {
      await player.toggle();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  function escape(event: KeyboardEvent): void {
    if (event.key !== 'Escape') return;
    requestClose();
  }
</script>

<svelte:window onkeydown={escape} />

<div
  class="lyr-full"
  class:accent
  class:poster={posterActive}
  class:closing
  style={posterVars}
  data-poster-parity={posterActive ? (posterLight ? 'light' : 'dark') : undefined}
  role="dialog"
  aria-modal="true"
  aria-label="Full-screen lyrics"
>
  <button class="lyr-full-tap" aria-label="Toggle lyrics controls" onclick={toggleControls}></button>

  {#if !lyrics?.synced}
    {#if !loading}<p class="lyr-full-empty">No synced lyrics</p>{/if}
  {:else if posterActive}
    {#if poster}
      <div class="lyr-poster" data-poster-line={poster.lineIndex}>
        {#if poster.gap}
          <span class="lyr-poster-gap" aria-label="Instrumental">♪</span>
        {:else}
          {#key poster.key}
            <div
              class="lyr-poster-line"
              class:lyr-poster-short={isShortLine(poster.text)}
              class:pop={!still}
              style:font-size={posterSize > 0 ? `${posterSize}px` : undefined}
            >{#if poster.words}{#each poster.words as word, w (w)}<span class="lyr-poster-word" class:sung={word.sung}>{word.text}</span>{#if w < poster.words.length - 1}{' '}{/if}{/each}{:else}{poster.text}{/if}</div>
          {/key}
        {/if}
      </div>
    {/if}
  {:else if view}
    {#key paintKey}
    <div class="lyr-full-block" style:top={`${view.top}%`}>
      {#each view.words as word, i (view.index + ':' + i)}
        <span class="lyr-full-word" class:on={word.shown}>{word.text}</span>{#if i < view.words.length - 1}{' '}{/if}
      {/each}
    </div>
    {/key}
  {/if}

  <div class="lyr-full-ctl" class:show={controls}>
    <button
      class="lyr-full-style"
      aria-label={posterMode ? 'Use classic lyrics' : 'Use poster lyrics'}
      aria-pressed={posterMode}
      onclick={toggleStyle}
    >
      {posterMode ? 'Poster' : 'Classic'}
    </button>
    <button
      class="lyr-full-accent"
      aria-label={accent ? 'Use plain colours' : 'Use the accent colour'}
      aria-pressed={accent}
      onclick={toggleAccent}
    >
      <span class="lyr-full-swatch"></span>
    </button>
    <button class="lyr-full-close" aria-label="Close full-screen lyrics" onclick={requestClose}>
      <Icon name="x" size={20} />
    </button>
    <div class="lyr-full-bottom">
      <p class="lyr-full-track">{trackLabel}</p>
      <button class="lyr-full-play" aria-label={player.state.playing ? 'Pause' : 'Play'} onclick={togglePlay}>
        <Icon name={player.state.playing ? 'pause' : 'play'} size={18} />
      </button>
    </div>
  </div>
</div>
