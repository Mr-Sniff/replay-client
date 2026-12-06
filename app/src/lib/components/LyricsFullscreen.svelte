<script lang="ts">
  import { onMount } from 'svelte';
  // Inter for the full-screen lyrics and Roboto Condensed for the poster word cloud (bundled, work offline).
  import '@fontsource-variable/inter/wght.css';
  import '@fontsource-variable/roboto-condensed/wght.css';
  import { Capacitor, SystemBars, SystemBarsStyle } from '@capacitor/core';
  import type { StructuredLyrics } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { player } from '../stores/player.svelte';
  import { ReplayPlayer } from '../native/player';
  import { settings } from '../stores/settings.svelte';
  import { registerBack } from '../stores/back.svelte';
  import { toast } from '../stores/toast.svelte';
  import { energy } from '../energy';
  import { hueOf, rgbToHex } from '../color';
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

  interface PosterWordLayout {
    text: string;
    at: number;
    /** Centre of the word box, relative to the centre of the finished cluster (layout px). */
    x: number;
    y: number;
    width: number;
    height: number;
    size: number;
    weight: number;
    rot: boolean;
  }

  interface PosterLineLayout {
    index: number;
    text: string;
    words: PosterWordLayout[];
    /** Fit for the whole line's bounding box; it never changes as words appear. */
    scale: number;
  }

  interface PosterGhost {
    layout: PosterLineLayout;
    key: string;
    fade: boolean;
  }

  interface PosterFrame {
    /** Per-word sung state when the line has real word times (Replay word sync). */
    words: { text: string; sung: boolean }[] | null;
    text: string;
    lineIndex: number;
    textIndex: number;
    gap: boolean;
    key: string;
    layout: PosterLineLayout | null;
    ghost: PosterGhost | null;
    /** Length of this line, used to time the zoom and the ghost fade. */
    windowMs: number;
  }

  /** A lyric line only counts for timing/shading when it has words (not an instrumental mark). */
  function meaningful(text: string): boolean {
    const value = text.trim();
    return value !== '' && value !== '♪';
  }

  const posterMode = $derived(settings.s.lyricsStyle === 'poster');
  /** Poster is a word-by-word lyric video: only word-synced songs can use it. */
  const posterActive = $derived(posterMode && !!lyrics?.wordSynced);
  const still = $derived(reducedMotion());

  let viewportW = $state(typeof window === 'undefined' ? 400 : window.innerWidth);
  let viewportH = $state(typeof window === 'undefined' ? 800 : window.innerHeight);
  let fontTick = $state(0);

  /** Deep and pale shades of the current accent, or a warm burgundy/cream fallback. */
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
  const posterHue = $derived(accentHex ? (hueOf(accentHex) ?? 8) : 8);

  /** HSL in the accent's hue, used for the two muted poster tones. */
  function hslHex(h: number, s: number, l: number): string {
    const hue = ((h % 360) + 360) % 360;
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
    const m = l - c / 2;
    let rgb: [number, number, number];
    if (hue < 60) rgb = [c, x, 0];
    else if (hue < 120) rgb = [x, c, 0];
    else if (hue < 180) rgb = [0, c, x];
    else if (hue < 240) rgb = [0, x, c];
    else if (hue < 300) rgb = [x, 0, c];
    else rgb = [c, 0, x];
    return rgbToHex(rgb.map((v) => (v + m) * 255));
  }

  const posterPale = $derived(hslHex(posterHue, 0.25, 0.55));
  const posterDeep = $derived(hslHex(posterHue, 0.35, 0.28));
  const posterLight = $derived(poster ? poster.textIndex % 2 === 1 : false);
  const posterBg = $derived(posterLight ? posterPale : posterDeep);
  const posterInk = $derived(posterLight ? posterDeep : posterPale);
  const posterVars = $derived(
    posterActive
      ? `--lyr-bg:${posterBg};--lyr-ink:${posterInk};--lyr-muted:color-mix(in srgb, ${posterInk} 62%, transparent);`
      : '',
  );

  // ---------- poster layout: one precomputed word cluster per line ----------
  const BASE_SIZE = 100;
  const layoutCache = new Map<string, PosterLineLayout>();
  const measureCache = new Map<string, number>();
  let measureCanvas: HTMLCanvasElement | null = null;

  /** Width of a word at a given size/weight, measured once with a cached canvas context. */
  function measure(text: string, size: number, weight: number): number {
    const key = `${weight}:${size}:${text}`;
    const cached = measureCache.get(key);
    if (cached !== undefined) return cached;
    let width = text.length * size * 0.43;
    try {
      if (!measureCanvas) measureCanvas = document.createElement('canvas');
      const ctx = measureCanvas.getContext('2d');
      if (ctx) {
        ctx.font = `${weight} ${size}px 'Roboto Condensed Variable', 'Roboto Condensed', sans-serif`;
        const measured = ctx.measureText(text).width;
        if (measured > 0) width = measured;
      }
    } catch {
      // fall back to the estimate above
    }
    measureCache.set(key, width);
    if (measureCache.size > 600) measureCache.clear();
    return width;
  }

  /** Small deterministic PRNG (mulberry32), so a line lays out the same on every render/seek. */
  function seeded(seed: number): () => number {
    let a = seed >>> 0;
    return () => {
      a = (a + 0x6d2b79f5) >>> 0;
      let t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  function seedFor(index: number, text: string): number {
    let h = (2166136261 ^ Math.imul(index + 1, 2654435761)) >>> 0;
    for (let i = 0; i < text.length; i += 1) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 16777619);
    }
    return h >>> 0;
  }

  function lettersOf(text: string): number {
    return text.replace(/[^A-Za-zÀ-ÿ']/g, '').length;
  }

  /** Function words and very short words stay at 1× so the content words can carry the line. */
  function smallWord(text: string): boolean {
    const word = text.toLowerCase().replace(/[^a-zà-ÿ']/g, '');
    if (word.length <= 3) return true;
    return ['the', 'and', 'you', "i'm", "i'd", "i'll", "i've", 'in', 'on', 'of', 'to', 'a', 'my', 'it'].includes(word);
  }

  interface Box {
    l: number;
    r: number;
    t: number;
    b: number;
  }

  function wordBox(word: PosterWordLayout): Box {
    const w = word.rot ? word.height : word.width;
    const h = word.rot ? word.width : word.height;
    return {
      l: word.x - w / 2,
      r: word.x + w / 2,
      t: word.y - h / 2,
      b: word.y + h / 2,
    };
  }

  function clusterBox(words: PosterWordLayout[]): Box {
    if (!words.length) return { l: 0, r: 0, t: 0, b: 0 };
    let l = Infinity;
    let r = -Infinity;
    let t = Infinity;
    let b = -Infinity;
    for (const word of words) {
      const box = wordBox(word);
      l = Math.min(l, box.l);
      r = Math.max(r, box.r);
      t = Math.min(t, box.t);
      b = Math.max(b, box.b);
    }
    return { l, r, t, b };
  }

  /**
   * Place every word of a line once: a tight cluster built around the words placed so far.
   * Later words go right on the same baseline (most common), on a new row below/above, or
   * rotated -90° along an edge. The whole cluster is then centred and fitted to the viewport.
   */
  function buildLayout(line: TimedLine): PosterLineLayout {
    const rng = seeded(seedFor(line.index, line.text));
    const letters = line.words.map((word) => lettersOf(word.text));
    let longest = -1;
    let longestLetters = -1;
    letters.forEach((n, i) => {
      if (n > longestLetters) {
        longestLetters = n;
        longest = i;
      }
    });
    // The line's longest word is usually its biggest, but not always.
    const boostLongest = rng() < 0.78;
    const sizes = line.words.map((word, i) => {
      if (smallWord(word.text)) return BASE_SIZE;
      let factor = 1.6 + rng() * 1.1 + Math.min(0.3, Math.max(0, letters[i] - 4) * 0.05);
      if (boostLongest && i === longest) factor = Math.max(factor, 2.55 + rng() * 0.4);
      return BASE_SIZE * Math.min(3, factor);
    });
    // When boosted, the longest word really is the biggest one on the line.
    if (boostLongest && longest >= 0) {
      const biggestOther = Math.max(...sizes.map((size, i) => (i === longest ? 0 : size)));
      sizes[longest] = Math.min(BASE_SIZE * 3, Math.max(sizes[longest] ?? BASE_SIZE, biggestOther * 1.06));
    }

    const placed: PosterWordLayout[] = [];
    for (let i = 0; i < line.words.length; i += 1) {
      const text = line.words[i].text;
      const size = sizes[i] ?? BASE_SIZE;
      const weight = smallWord(text) ? 400 : 500;
      const width = measure(text, size, weight);
      const height = size * 0.76;
      let rot = false;
      let x = 0;
      let y = 0;

      if (i > 0) {
        const box = clusterBox(placed);
        const last = placed[placed.length - 1];
        const lettersInWord = lettersOf(text);
        const roll = rng();
        let mode: 'right' | 'below' | 'above' | 'side';
        if (lettersInWord < 4) {
          if (roll < 0.64) mode = 'right';
          else if (roll < 0.84) mode = 'below';
          else mode = 'above';
        } else if (roll < 0.58) {
          mode = 'right';
        } else if (roll < 0.76) {
          mode = 'below';
        } else if (roll < 0.88) {
          mode = 'above';
        } else {
          mode = 'side';
        }

        // Placing "right" of a rotated word would drop the new word onto its neighbour.
        if (mode === 'right' && last.rot) mode = 'below';

        if (mode === 'right') {
          // Baseline-aligned to the word just placed, with a slightly negative gap.
          const lastBox = wordBox(last);
          x = lastBox.r - size * 0.05 + width / 2;
          y = last.rot ? last.y : lastBox.b - height / 2;
          // A very long row would scale the whole cluster down too far: wrap it instead.
          const rowLimit = Math.max(2.6 * (box.b - box.t), 3.2 * BASE_SIZE);
          if (i >= 2 && Math.max(box.r, x + width / 2) - box.l > rowLimit) mode = 'below';
        }

        if (mode === 'below') {
          const span = Math.max(0, box.r - box.l - width);
          x = box.l + width / 2 + rng() * span;
          y = box.b + height / 2 - size * 0.08;
        } else if (mode === 'above') {
          const span = Math.max(0, box.r - box.l - width);
          x = box.l + width / 2 + rng() * span;
          y = box.t - height / 2 + size * 0.08;
        } else if (mode === 'side') {
          // Rotated -90°, standing against the cluster's left or right edge.
          rot = true;
          const across = height;
          const along = width;
          const sideRight = rng() < 0.5;
          x = sideRight ? box.r + across / 2 - size * 0.02 : box.l - across / 2 + size * 0.02;
          const span = Math.max(0, box.b - box.t - along);
          y = box.t + along / 2 + rng() * span;
        }
      }

      placed.push({
        text,
        at: line.words[i].at,
        x,
        y,
        width,
        height,
        size,
        weight,
        rot,
      });
    }

    const box = clusterBox(placed);
    const cx = (box.l + box.r) / 2;
    const cy = (box.t + box.b) / 2;
    const clusterW = Math.max(1, box.r - box.l);
    const clusterH = Math.max(1, box.b - box.t);
    // Scale from the FULL line so nothing jumps as words appear; only the last 4 % is a slow zoom.
    const scale = Math.min(
      (viewportW * 0.8) / clusterW,
      (viewportH * 0.8) / clusterH,
      6,
    );
    const words = placed.map((word) => ({ ...word, x: word.x - cx, y: word.y - cy }));
    const layout: PosterLineLayout = { index: line.index, text: line.text, words, scale };
    layoutCache.set(`${viewportW}x${viewportH}:${fontTick}:${line.index}:${line.text}`, layout);
    if (layoutCache.size > 240) layoutCache.clear();
    return layout;
  }

  function layoutFor(line: TimedLine): PosterLineLayout {
    const key = `${viewportW}x${viewportH}:${fontTick}:${line.index}:${line.text}`;
    return layoutCache.get(key) ?? buildLayout(line);
  }

  function wordStyle(word: PosterWordLayout, scale: number): string {
    const x = (word.x * scale).toFixed(2);
    const y = (word.y * scale).toFixed(2);
    const size = (word.size * scale).toFixed(2);
    const rotate = word.rot ? ' rotate(-90deg)' : '';
    return `left:calc(50% + ${x}px);top:calc(50% + ${y}px);font-size:${size}px;font-weight:${word.weight};transform:translate(-50%,-50%)${rotate};`;
  }

  // The current line's cluster, the ghost of the last finished one, and each word's sung state.
  const poster = $derived.by<PosterFrame | null>(() => {
    if (!posterActive) return null;
    const t = posMs;
    let idx = -1;
    for (let i = 0; i < timed.length; i += 1) {
      if (timed[i].start <= t) idx = i;
    }
    if (idx < 0) {
      return {
        words: null,
        text: '',
        lineIndex: -1,
        textIndex: 0,
        gap: true,
        key: 'gap-0',
        layout: null,
        ghost: null,
        windowMs: 4000,
      };
    }
    let textIndex = 0;
    for (let i = 0; i <= idx; i += 1) {
      if (meaningful(timed[i].text)) textIndex += 1;
    }
    const line = timed[idx];
    const gap = !meaningful(line.text);
    const next = idx + 1 < timed.length ? timed[idx + 1].start : undefined;
    const windowMs =
      next !== undefined && next > line.start ? Math.min(8000, Math.max(900, next - line.start)) : 4000;
    // Only the last finished cluster survives, as a blurred ghost behind the new line.
    let ghostIdx = -1;
    for (let i = idx - 1; i >= 0; i -= 1) {
      if (meaningful(timed[i].text)) {
        ghostIdx = i;
        break;
      }
    }
    const ghost: PosterGhost | null =
      ghostIdx >= 0
        ? {
            layout: layoutFor(timed[ghostIdx]),
            key: `ghost-${timed[ghostIdx].index}-${gap ? 'gap' : line.index}`,
            fade: !gap,
          }
        : null;
    if (gap) {
      return {
        words: null,
        text: '',
        lineIndex: line.index,
        textIndex,
        gap: true,
        key: `gap-${line.index}`,
        layout: null,
        ghost,
        windowMs,
      };
    }
    return {
      words: line.words.map((word) => ({ text: word.text, sung: t >= word.at })),
      text: line.text,
      lineIndex: line.index,
      textIndex,
      gap: false,
      key: `line-${line.index}`,
      layout: layoutFor(line),
      ghost,
      windowMs,
    };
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

    // Roboto Condensed may land after the first frame; measure/relayout once it does.
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    fonts
      ?.load("400 16px 'Roboto Condensed Variable'")
      .then(() => fonts.load("500 16px 'Roboto Condensed Variable'"))
      .then(() => {
        measureCache.clear();
        layoutCache.clear();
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
  {:else if poster}
    <div class="lyr-poster" data-poster-line={poster.lineIndex}>
      {#if poster.ghost}
        {#key poster.ghost.key}
          <div
            class="lyr-poster-ghost"
            class:fade={poster.ghost.fade && !still}
            style:animation-duration={poster.ghost.fade && !still ? `${poster.windowMs}ms` : undefined}
            aria-hidden="true"
          >
            {#each poster.ghost.layout.words as word, w (w)}
              <span
                class="lyr-poster-ghost-word"
                style={wordStyle(word, poster.ghost.layout.scale * 1.8)}
              >{word.text}</span>
            {/each}
          </div>
        {/key}
      {/if}
      {#if !poster.gap && poster.layout}
        {#key poster.key}
          <div
            class="lyr-poster-cluster"
            class:zoom={!still}
            style:animation-duration={`${poster.windowMs}ms`}
          >
            {#each poster.layout.words as word, w (w)}
              <span
                class="lyr-poster-word"
                class:sung={poster.words?.[w]?.sung}
                class:pop={!still}
                style={wordStyle(word, poster.layout.scale)}
              >{word.text}</span>
            {/each}
          </div>
        {/key}
      {/if}
    </div>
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
      aria-label={!lyrics?.wordSynced
        ? 'Poster needs word-synced lyrics'
        : posterMode
          ? 'Use classic lyrics'
          : 'Use poster lyrics'}
      aria-pressed={posterMode}
      disabled={!lyrics?.wordSynced}
      title={!lyrics?.wordSynced ? 'Poster needs word-synced lyrics' : undefined}
      onclick={toggleStyle}
    >
      {posterMode ? 'Poster' : 'Classic'}
    </button>
    {#if !lyrics?.wordSynced && controls}
      <span class="lyr-full-style-hint">Poster needs word-synced lyrics</span>
    {/if}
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

<style>
  /* Poster: a kinetic word cloud over monochrome backgrounds that hard-cut per line. */
  .lyr-full.poster {
    transition: none;
  }
  .lyr-poster {
    position: absolute;
    inset: 0;
    z-index: 1;
    overflow: hidden;
    pointer-events: none;
    color: var(--lyr-ink);
    font-family: 'Roboto Condensed Variable', 'Roboto Condensed', var(--font, system-ui), sans-serif;
  }
  .lyr-poster-cluster,
  .lyr-poster-ghost {
    position: absolute;
    inset: 0;
  }
  .lyr-poster-ghost {
    z-index: 0;
    opacity: .35;
    filter: blur(10px);
  }
  .lyr-poster-ghost.fade {
    animation: lyr-poster-ghost-out linear forwards;
  }
  @keyframes lyr-poster-ghost-out {
    from { opacity: .35; }
    to { opacity: 0; }
  }
  .lyr-poster-cluster {
    z-index: 1;
  }
  .lyr-poster-cluster.zoom {
    animation: lyr-poster-zoom linear;
  }
  @keyframes lyr-poster-zoom {
    from { scale: 1; }
    to { scale: 1.04; }
  }
  .lyr-poster-word {
    position: absolute;
    display: block;
    white-space: nowrap;
    line-height: 0.9;
    letter-spacing: -0.01em;
    opacity: 0;
    font-family: inherit;
  }
  .lyr-poster-ghost-word {
    position: absolute;
    display: block;
    white-space: nowrap;
    line-height: 0.9;
    letter-spacing: -0.01em;
    font-family: inherit;
  }
  .lyr-poster-word.sung {
    opacity: 1;
  }
  .lyr-poster-word.pop.sung {
    animation: lyr-poster-pop 150ms cubic-bezier(.2, .75, .3, 1);
  }
  @keyframes lyr-poster-pop {
    from { opacity: 0; scale: .85; filter: blur(4px); }
    to { opacity: 1; scale: 1; filter: blur(0); }
  }
  @media (prefers-reduced-motion: reduce) {
    .lyr-poster-cluster.zoom,
    .lyr-poster-ghost.fade,
    .lyr-poster-word.pop.sung {
      animation: none;
    }
  }
  .lyr-full-style:disabled {
    opacity: .45;
  }
  .lyr-full-style-hint {
    position: absolute;
    top: calc(var(--safe-top) + 54px);
    left: 16px;
    max-width: calc(100% - 148px);
    font-size: var(--fs-11);
    line-height: 1.25;
    color: var(--lyr-muted);
    pointer-events: none;
  }
</style>
