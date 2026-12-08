<script lang="ts">
  import { onMount } from 'svelte';
  // Inter for the full-screen lyrics, Roboto Condensed for the poster word cloud and Anton for
  // short Bold lines (all bundled, so they work offline).
  import '@fontsource-variable/inter/wght.css';
  import '@fontsource-variable/roboto-condensed/wght.css';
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
  import { lyricsLeadMs } from '../lyrics-timing';
  import { rgbToHex } from '../color';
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
    /** 0..1: how much longer than normal the word is held (real word timings only). */
    hold?: number;
    /** How long the word is sung, ms (real word timings only). */
    holdMs?: number;
  }

  /** Extra letter spacing a fully held word stretches to (em). */
  const HOLD_SPREAD = 0.08;

  /**
   * A held word lasts much longer than its letters need: a sung word takes roughly
   * 120 ms + 75 ms per letter. About 2.4× that (and at least 0.8 s) starts to count as held;
   * across the synced library that is roughly one word in ten.
   */
  function holdOf(text: string, ms: number): number {
    if (!(ms >= 800)) return 0;
    const letters = Math.max(1, text.replace(/[^\p{L}\p{N}]/gu, '').length);
    const ratio = ms / (120 + 75 * letters);
    return Math.max(0, Math.min(1, (ratio - 2.4) / 2.5));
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
          words: line.words.map((word) => {
            const ms = word.end !== undefined ? word.end - word.start : 0;
            const hold = holdOf(word.text, ms);
            return hold > 0
              ? { text: word.text, at: word.start + offset, hold, holdMs: ms }
              : { text: word.text, at: word.start + offset };
          }),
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
    const t = posMs + lyricsLeadMs();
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
    /** 0..1 held-word strength and its sung length (ms). */
    hold: number;
    holdMs: number;
    /** Centre of the word's ink box, relative to the centre of the finished cluster (layout px). */
    x: number;
    y: number;
    /** Ink box size at layout scale, before rotation. */
    w: number;
    h: number;
    size: number;
    weight: number;
    rot: boolean;
    /** Offset from the ink centre to the centre of the CSS box (layout px). */
    dx: number;
    dy: number;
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

  interface BoldFrame {
    /** Per-word sung state when the line has real word times; the rest stay dimmed. */
    words: { text: string; sung: boolean }[] | null;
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

  const STYLE_OPTIONS: { value: 'classic' | 'bold' | 'poster'; label: string }[] = [
    { value: 'classic', label: 'Classic' },
    { value: 'bold', label: 'Bold' },
    { value: 'poster', label: 'Poster' },
  ];

  const posterMode = $derived(settings.s.lyricsStyle === 'poster');
  const boldMode = $derived(settings.s.lyricsStyle === 'bold');
  /** Poster is a word-by-word lyric video: only word-synced songs can use it. */
  const posterActive = $derived(posterMode && !!lyrics?.wordSynced);
  /** Bold shows a whole line and works for any synced lyrics (word or line times). */
  const boldActive = $derived(boldMode && !!lyrics?.synced);
  const styleActive = $derived(posterActive || boldActive);
  const still = $derived(reducedMotion());

  let viewportW = $state(typeof window === 'undefined' ? 400 : window.innerWidth);
  let viewportH = $state(typeof window === 'undefined' ? 800 : window.innerHeight);
  let fontTick = $state(0);

  /**
   * Android scales WebView text with the system font size (textZoom), but canvas measurements are
   * not scaled, so the poster layout came out with words larger than measured (overlaps, off
   * centre). Measure the real ratio once per font load and divide rendered font sizes by it.
   */
  let textZoom = $state(1);
  function measureTextZoom(): void {
    try {
      const probe = document.createElement('span');
      probe.textContent = 'Hamburgefonstiv';
      probe.style.cssText =
        "position:absolute;left:-9999px;top:0;visibility:hidden;white-space:nowrap;line-height:1;letter-spacing:0;font:500 100px 'Roboto Condensed Variable','Roboto Condensed',sans-serif";
      document.body.appendChild(probe);
      const dom = probe.getBoundingClientRect().width;
      probe.remove();
      if (!measureCanvas) measureCanvas = document.createElement('canvas');
      const ctx = measureCanvas.getContext('2d');
      if (!ctx || !dom) return;
      ctx.font = "500 100px 'Roboto Condensed Variable', 'Roboto Condensed', sans-serif";
      const canvas = ctx.measureText('Hamburgefonstiv').width;
      const ratio = canvas ? dom / canvas : 1;
      textZoom = ratio > 0.5 && ratio < 3 && Math.abs(ratio - 1) > 0.02 ? ratio : 1;
    } catch {
      textZoom = 1;
    }
  }

  /** HSL in the accent's hue, used for the two muted poster/Bold tones. */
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

  function rgbToHsl(rgb: [number, number, number]): { h: number; s: number; l: number } {
    const r = rgb[0] / 255;
    const g = rgb[1] / 255;
    const b = rgb[2] / 255;
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const d = mx - mn;
    const l = (mx + mn) / 2;
    if (d === 0) return { h: 0, s: 0, l };
    const s = d / (1 - Math.abs(2 * l - 1));
    let h: number;
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    return { h: (h * 60 + 360) % 360, s, l };
  }

  /**
   * Read the current accent through a hidden probe whose `color` resolves `var(--tint-1)`.
   * getComputedStyle on the custom property itself can return the raw (or mid-transition) value;
   * the probe's `color` is always a concrete rgb/rgba() colour.
   */
  let accentProbe: HTMLDivElement | null = null;
  function readAccent(): { h: number; s: number; l: number } | null {
    try {
      if (!accentProbe && typeof document !== 'undefined') {
        accentProbe = document.createElement('div');
        accentProbe.setAttribute('aria-hidden', 'true');
        accentProbe.style.cssText =
          'position:fixed;left:-9999px;top:0;width:1px;height:1px;visibility:hidden;pointer-events:none;color:var(--tint-1)';
        document.body.appendChild(accentProbe);
      }
      if (!accentProbe) return null;
      const raw = getComputedStyle(accentProbe).color.trim();
      const m = raw.match(
        /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i,
      );
      if (!m) return null;
      if (m[4] !== undefined) {
        const alpha = m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
        if (!(alpha > 0.05)) return null;
      }
      return rgbToHsl([Number(m[1]), Number(m[2]), Number(m[3])]);
    } catch {
      return null;
    }
  }

  let accentHsl = $state<{ h: number; s: number; l: number } | null>(null);

  function refreshAccent(): void {
    const next = readAccent();
    const prev = accentHsl;
    if (next && prev) {
      const close =
        Math.abs(next.h - prev.h) < 0.5 &&
        Math.abs(next.s - prev.s) < 0.01 &&
        Math.abs(next.l - prev.l) < 0.01;
      if (close) return;
    } else if (!next && !prev) {
      return;
    }
    accentHsl = next;
  }

  /**
   * Deep and pale background tones plus their ink. Both tones keep the accent's hue and a muted
   * share of its saturation (so grey covers stay grey), and the ink sits ~30 L points away.
   * The burgundy/cream pair is only used when no accent can be read at all.
   */
  const tones = $derived.by(() => {
    const a = accentHsl;
    if (!a) return { light: '#f3dcae', dark: '#4a0a0a', onLight: '#4a0a0a', onDark: '#f3dcae' };
    const s = Math.min(0.45, Math.max(0, a.s * 0.6));
    return {
      light: hslHex(a.h, s, 0.62),
      dark: hslHex(a.h, s, 0.22),
      onLight: hslHex(a.h, s, 0.32),
      onDark: hslHex(a.h, s, 0.52),
    };
  });

  // ---------- poster layout: one precomputed word cluster per line ----------
  const BASE_SIZE = 100;
  const layoutCache = new Map<string, PosterLineLayout>();
  interface Metrics {
    /** Ink box size. */
    w: number;
    h: number;
    /** Ink centre relative to the centre of the word's CSS box (line-height: 1). */
    dx: number;
    dy: number;
  }
  const measureCache = new Map<string, Metrics>();
  let measureCanvas: HTMLCanvasElement | null = null;

  /**
   * Measure a word's real ink box in the live font: actualBoundingBoxAscent/Descent/Left/Right,
   * plus where that ink box sits relative to the CSS box (advance width × font size).
   */
  function measure(text: string, size: number, weight: number): Metrics {
    // Ink metrics scale linearly with font size: measure each word once at BASE_SIZE and scale,
    // so the layout's many random sizes don't each cost a canvas text measurement.
    const base = measureAt(text, BASE_SIZE, weight);
    const k = size / BASE_SIZE;
    return { w: base.w * k, h: base.h * k, dx: base.dx * k, dy: base.dy * k };
  }

  function measureAt(text: string, size: number, weight: number): Metrics {
    const key = `${weight}:${size}:${text}`;
    const cached = measureCache.get(key);
    if (cached !== undefined) return cached;
    let w = text.length * size * 0.43;
    let h = size * 0.72;
    let dx = 0;
    let dy = 0;
    try {
      if (!measureCanvas) measureCanvas = document.createElement('canvas');
      const ctx = measureCanvas.getContext('2d');
      if (ctx) {
        ctx.font = `${weight} ${size}px 'Roboto Condensed Variable', 'Roboto Condensed', sans-serif`;
        const m = ctx.measureText(text);
        const advance = m.width;
        const ascent = m.actualBoundingBoxAscent ?? size * 0.72;
        const descent = m.actualBoundingBoxDescent ?? size * 0.2;
        const left = m.actualBoundingBoxLeft ?? 0;
        const right = m.actualBoundingBoxRight ?? advance;
        const fontAscent = m.fontBoundingBoxAscent ?? size * 0.93;
        const fontDescent = m.fontBoundingBoxDescent ?? size * 0.24;
        const inkLeft = -left;
        const inkRight = right;
        const inkW = Math.max(advance * 0.4, inkRight - inkLeft);
        const inkH = Math.max(size * 0.3, ascent + descent);
        // With line-height: 1 and font-size = size, the baseline sits this far below the box top.
        const baseline = (size - (fontAscent + fontDescent)) / 2 + fontAscent;
        const inkCx = inkLeft + inkW / 2;
        const inkCy = baseline - ascent + inkH / 2;
        w = inkW;
        h = inkH;
        dx = inkCx - advance / 2;
        dy = inkCy - size / 2;
      }
    } catch {
      // fall back to the estimate above
    }
    const metrics: Metrics = { w, h, dx, dy };
    measureCache.set(key, metrics);
    if (measureCache.size > 600) measureCache.clear();
    return metrics;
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
    // Rotated words are -90°, so their ink box swaps width and height around the same centre.
    const w = word.rot ? word.h : word.w;
    const h = word.rot ? word.w : word.h;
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

  /** True when two ink boxes overlap or come closer than a small clearance. */
  function overlaps(a: Box, b: Box): boolean {
    // A small clearance (6% of the smaller word's ink height) so letters never touch.
    const pad = Math.min(a.b - a.t, b.b - b.t) * 0.06;
    const iw = Math.min(a.r, b.r) - Math.max(a.l, b.l) + pad;
    const ih = Math.min(a.b, b.b) - Math.max(a.t, b.t) + pad;
    if (iw <= 0 || ih <= 0) return false;
    const area = Math.max(1, (a.r - a.l) * (a.b - a.t));
    const other = Math.max(1, (b.r - b.l) * (b.b - b.t));
    return (iw * ih) / Math.min(area, other) > 0;
  }

  interface Candidate {
    x: number;
    y: number;
    rot: boolean;
  }

  function candidateBox(candidate: Candidate, metrics: Metrics): Box {
    const w = candidate.rot ? metrics.h : metrics.w;
    const h = candidate.rot ? metrics.w : metrics.h;
    return {
      l: candidate.x - w / 2,
      r: candidate.x + w / 2,
      t: candidate.y - h / 2,
      b: candidate.y + h / 2,
    };
  }

  function fits(candidate: Candidate, metrics: Metrics, placed: PosterWordLayout[]): boolean {
    const box = candidateBox(candidate, metrics);
    for (const word of placed) {
      if (overlaps(box, wordBox(word))) return false;
    }
    return true;
  }

  /**
   * Place every word of a line once: a tight cluster built around the words placed so far.
   * Later words go right of the previous word (most common), on a new row below/above, or
   * rotated -90° along an edge. Every candidate is checked against the real ink boxes and
   * rejected on overlap, so the dense cluster stays readable. All random choices (sizes,
   * preferences, candidate offsets) come from `rng`, so the same stream always arranges the
   * line the same way; buildLayout runs it several times with one stream to get variants.
   * Returns the placed words before centring: the first word sits at (0, 0).
   */
  function arrange(line: TimedLine, rng: () => number): PosterWordLayout[] {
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
    // Held words are sung with weight: they grow with how long they are held, even short ones ("oh").
    line.words.forEach((word, i) => {
      const hold = word.hold ?? 0;
      if (hold > 0) sizes[i] = Math.min(BASE_SIZE * 3, Math.max(sizes[i] ?? BASE_SIZE, BASE_SIZE * (2 + hold)));
    });

    const placed: PosterWordLayout[] = [];
    for (let i = 0; i < line.words.length; i += 1) {
      const text = line.words[i].text;
      const size = sizes[i] ?? BASE_SIZE;
      const weight = smallWord(text) ? 400 : 500;
      const measured = measure(text, size, weight);
      // A held word stretches its letter spacing while it is sung: reserve the final width.
      const hold = line.words[i].hold ?? 0;
      const metrics =
        hold > 0
          ? { ...measured, w: measured.w + lettersOf(text) * HOLD_SPREAD * hold * size }
          : measured;
      // A tight but safe optical gap; rows are still spaced by the real ascent/descent.
      const gap = size * 0.09;
      let chosen: Candidate;

      if (i === 0) {
        chosen = { x: 0, y: 0, rot: false };
      } else {
        const box = clusterBox(placed);
        const last = placed[placed.length - 1];
        const lastBox = wordBox(last);
        const lettersInWord = lettersOf(text);
        const roll = rng();
        let preferred: 'right' | 'below' | 'above' | 'side';
        if (lettersInWord < 4) {
          if (roll < 0.64) preferred = 'right';
          else if (roll < 0.84) preferred = 'below';
          else preferred = 'above';
        } else if (roll < 0.58) {
          preferred = 'right';
        } else if (roll < 0.76) {
          preferred = 'below';
        } else if (roll < 0.88) {
          preferred = 'above';
        } else {
          preferred = 'side';
        }

        // A run of words on one row would scale the whole cluster down too far: wrap it.
        const rowLimit = Math.max(2.8 * (box.b - box.t), 3.4 * BASE_SIZE);
        const canRight = !last.rot && (i < 2 || box.r + gap + metrics.w <= box.l + rowLimit);
        const xSpan = Math.max(0, box.r - box.l - metrics.w);

        // Side by side on one row needs a real word space, or two same-size words read as one
        // ("But I" → "ButI").
        const space = Math.max(size, last.size) * 0.3;
        const right = (): Candidate => ({
          x: lastBox.r + space + metrics.w / 2,
          y: last.y,
          rot: false,
        });
        const below = (): Candidate => ({
          x: box.l + metrics.w / 2 + rng() * xSpan,
          y: box.b + gap + metrics.h / 2,
          rot: false,
        });
        const above = (): Candidate => ({
          x: box.l + metrics.w / 2 + rng() * xSpan,
          y: box.t - gap - metrics.h / 2,
          rot: false,
        });
        const side = (rightSide: boolean): Candidate => {
          const along = metrics.w;
          const span = Math.max(0, box.b - box.t - along);
          return {
            x: rightSide ? box.r + gap + metrics.h / 2 : box.l - gap - metrics.h / 2,
            y: box.t + along / 2 + rng() * span,
            rot: true,
          };
        };

        const order: Candidate[] = [];
        const pushRight = (): void => {
          if (canRight) order.push(right());
        };
        const pushRows = (): void => {
          order.push(below(), below(), below(), above(), above());
        };
        const pushSides = (): void => {
          order.push(side(true), side(false));
        };

        if (preferred === 'right') {
          pushRight();
          pushRows();
          pushSides();
        } else if (preferred === 'above') {
          pushRows();
          pushRight();
          pushSides();
        } else if (preferred === 'side') {
          pushSides();
          pushRows();
          pushRight();
        } else {
          pushRows();
          pushRight();
          pushSides();
        }

        // A fresh row below the cluster is always free, so this fallback never overlaps.
        chosen = order.find((candidate) => fits(candidate, metrics, placed)) ?? {
          x: box.l + metrics.w / 2,
          y: box.b + gap + metrics.h / 2,
          rot: false,
        };
      }

      placed.push({
        text,
        at: line.words[i].at,
        hold,
        holdMs: line.words[i].holdMs ?? 0,
        x: chosen.x,
        y: chosen.y,
        w: metrics.w,
        h: metrics.h,
        size,
        weight,
        rot: chosen.rot,
        dx: metrics.dx,
        dy: metrics.dy,
      });
    }

    return placed;
  }

  interface PosterAttempt {
    /** Placed words before centring. */
    words: PosterWordLayout[];
    box: Box;
    /** Fit scale for this attempt at the current viewport. */
    scale: number;
    /** Share of the viewport the scaled cluster covers (0..1). */
    fill: number;
    /** Coarse shape description, used to keep consecutive lines from repeating. */
    signature: string;
  }

  /** How many random arrangements are tried per line. */
  const ATTEMPTS = 10;
  /** Attempts filling less than this share of the best one are discarded. */
  const GOOD_FILL = 0.8;
  /** After a line with a sideways word, an upright attempt may fill down to this share of the best. */
  const SIDEWAYS_FILL = 0.6;

  function thirdOf(value: number, lo: number, hi: number): number {
    const t = (value - lo) / Math.max(1, hi - lo);
    return t < 1 / 3 ? 0 : t < 2 / 3 ? 1 : 2;
  }

  /**
   * A coarse shape fingerprint: aspect bucket, number of rows, rotation, and which third of
   * the cluster box holds the biggest word. Two lines with the same signature read as nearly
   * the same layout, so consecutive duplicates are avoided.
   */
  function shapeSignature(words: PosterWordLayout[], box: Box): string {
    const width = Math.max(1, box.r - box.l);
    const height = Math.max(1, box.b - box.t);
    const ratio = width / height;
    const aspect = ratio < 0.6 ? 'tall' : ratio < 1.1 ? 'square' : ratio < 1.8 ? 'wide' : 'strip';
    const rows = new Set<number>();
    let rotated = false;
    let biggest: PosterWordLayout | undefined;
    for (const word of words) {
      if (word.rot) rotated = true;
      else rows.add(Math.round(word.y / (0.5 * BASE_SIZE)));
      if (!biggest || word.w * word.h > biggest.w * biggest.h) biggest = word;
    }
    const col = thirdOf(biggest?.x ?? 0, box.l, box.r);
    const row = thirdOf(biggest?.y ?? 0, box.t, box.b);
    return `${aspect}/${rows.size}/${rotated ? 'r' : 'n'}/${col}${row}`;
  }

  /** One attempt: arrange the line, then measure its fitted cluster and fill of the screen. */
  function attemptsFor(line: TimedLine, rng: () => number): PosterAttempt[] {
    const attempts: PosterAttempt[] = [];
    for (let n = 0; n < ATTEMPTS; n += 1) {
      const words = arrange(line, rng);
      const box = clusterBox(words);
      const clusterW = Math.max(1, box.r - box.l);
      const clusterH = Math.max(1, box.b - box.t);
      // Fit the FULL line, so nothing jumps as words appear: 80 % width, 70 % height.
      const scale = Math.min((viewportW * 0.8) / clusterW, (viewportH * 0.7) / clusterH, 6);
      const fill = (clusterW * scale * clusterH * scale) / Math.max(1, viewportW * viewportH);
      attempts.push({ words, box, scale, fill, signature: shapeSignature(words, box) });
    }
    return attempts;
  }

  /**
   * Best-fit-but-random: keep the attempts that fill the screen nearly as well as the best
   * one, then pick one uniformly. That keeps the screen use of the old single best arrangement
   * while letting the layout vary. When a shape would repeat the previous line it is skipped,
   * unless that would empty the good set.
   */
  function pickAttempt(attempts: PosterAttempt[], roll: number, skip: string | null): number {
    let best = 0;
    for (const attempt of attempts) best = Math.max(best, attempt.fill);
    const good: number[] = [];
    attempts.forEach((attempt, i) => {
      if (attempt.fill >= best * GOOD_FILL) good.push(i);
    });
    // A sideways word is the most recognisable shape: never two lines in a row when avoidable
    // (tall phone screens would otherwise pick one for every other line).
    const afterSideways = skip !== null && skip.includes('/r/');
    let varied = skip === null ? good : good.filter((i) => attempts[i].signature !== skip);
    if (afterSideways) {
      // Give up a little more fill for an upright line, rather than another sideways word.
      const upright = attempts
        .map((attempt, i) => ({ attempt, i }))
        .filter(({ attempt }) => !attempt.signature.includes('/r/') && attempt.fill >= best * SIDEWAYS_FILL)
        .map(({ i }) => i);
      if (upright.length) varied = upright;
    }
    const pool = varied.length ? varied : good;
    if (!pool.length) return 0;
    return pool[Math.floor(roll * pool.length)];
  }

  /** The timed line just before this one, in the same list buildLayout is called from. */
  function previousLine(line: TimedLine): TimedLine | null {
    const at = timed.findIndex((entry) => entry === line);
    if (at > 0) return timed[at - 1];
    if (at === 0) return null;
    // Not in the current list (stale call): fall back to lyric order.
    let previous: TimedLine | null = null;
    for (const entry of timed) {
      if (entry.index >= line.index) break;
      previous = entry;
    }
    return previous;
  }

  const signatureCache = new Map<string, string>();

  /**
   * Signature of a line's unconstrained pick: the same attempts and random pick without the
   * anti-repeat filter, from the line's own seed. This is what the next line compares against,
   * so a line's choice never depends on the line before it (no recursion). Cached like layouts.
   */
  function signatureOf(line: TimedLine): string {
    const key = `${viewportW}x${viewportH}:${fontTick}:${line.index}:${line.text}`;
    const cached = signatureCache.get(key);
    if (cached !== undefined) return cached;
    const rng = seeded(seedFor(line.index, line.text));
    const attempts = attemptsFor(line, rng);
    const signature = attempts[pickAttempt(attempts, rng(), null)].signature;
    signatureCache.set(key, signature);
    if (signatureCache.size > 240) signatureCache.clear();
    return signature;
  }

  /**
   * Build one line's finished layout. Ten arrangements are tried from the line's seed (one rng
   * stream, so each differs); the pick favours good screen fill but is random, and avoids
   * repeating the previous line's shape. The chosen cluster is then centred and scaled so
   * nothing jumps as words appear.
   */
  function buildLayout(line: TimedLine): PosterLineLayout {
    const rng = seeded(seedFor(line.index, line.text));
    const attempts = attemptsFor(line, rng);
    const previous = previousLine(line);
    const skip = previous ? signatureOf(previous) : null;
    const roll = rng();
    // The unconstrained pick (same roll as signatureOf would use) is what the next line compares
    // against: remember it now so the next line doesn't rebuild this line's attempts.
    const ownKey = `${viewportW}x${viewportH}:${fontTick}:${line.index}:${line.text}`;
    if (!signatureCache.has(ownKey)) signatureCache.set(ownKey, attempts[pickAttempt(attempts, roll, null)].signature);
    const chosen = attempts[pickAttempt(attempts, roll, skip)];
    const box = chosen.box;
    const cx = (box.l + box.r) / 2;
    const cy = (box.t + box.b) / 2;
    const words = chosen.words.map((word) => ({ ...word, x: word.x - cx, y: word.y - cy }));
    const layout: PosterLineLayout = { index: line.index, text: line.text, words, scale: chosen.scale };
    layoutCache.set(`${viewportW}x${viewportH}:${fontTick}:${line.index}:${line.text}`, layout);
    if (layoutCache.size > 240) layoutCache.clear();
    return layout;
  }

  function layoutFor(line: TimedLine): PosterLineLayout {
    const key = `${viewportW}x${viewportH}:${fontTick}:${line.index}:${line.text}`;
    return layoutCache.get(key) ?? buildLayout(line);
  }

  /**
   * Place the CSS box so its ink box is centred on the layout point. A word rotated -90° has its
   * ink offset rotated with it, so the anchor is shifted differently.
   */
  function wordStyle(word: PosterWordLayout, scale: number): string {
    const anchorX = word.rot ? word.x - word.dy : word.x - word.dx;
    const anchorY = word.rot ? word.y + word.dx : word.y - word.dy;
    const x = (anchorX * scale).toFixed(2);
    const y = (anchorY * scale).toFixed(2);
    const size = ((word.size * scale) / textZoom).toFixed(2);
    const rotate = word.rot ? ' rotate(-90deg)' : '';
    return `left:calc(50% + ${x}px);top:calc(50% + ${y}px);font-size:${size}px;font-weight:${word.weight};transform:translate(-50%,-50%)${rotate};`;
  }

  // The current line's cluster, the ghost of the last finished one, and each word's sung state.
  const poster = $derived.by<PosterFrame | null>(() => {
    if (!posterActive) return null;
    const t = posMs + lyricsLeadMs();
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

  // Bold: the whole current line at once, with a hard colour cut on every line.
  const bold = $derived.by<BoldFrame | null>(() => {
    if (!boldActive) return null;
    const t = posMs + lyricsLeadMs();
    let idx = -1;
    for (let i = 0; i < timed.length; i += 1) {
      if (timed[i].start <= t) idx = i;
    }
    if (idx < 0) {
      return { words: null, text: '', lineIndex: -1, textIndex: 0, gap: true, key: 'bold-gap-0' };
    }
    let textIndex = 0;
    for (let i = 0; i <= idx; i += 1) {
      if (meaningful(timed[i].text)) textIndex += 1;
    }
    const line = timed[idx];
    const gap = !meaningful(line.text);
    // Real word times keep the whole line up and fill each word in as it is sung.
    const timedWords = !gap && !!lyrics?.line[line.index]?.words?.length;
    return {
      words: timedWords ? line.words.map((word) => ({ text: word.text, sung: t >= word.at })) : null,
      text: gap ? '' : line.text,
      lineIndex: line.index,
      textIndex,
      gap,
      key: gap ? `bold-gap-${line.index}` : `bold-line-${line.index}`,
    };
  });

  function isShortLine(text: string): boolean {
    const value = text.trim();
    if (value.length > 14) return false;
    return value.split(/\s+/).filter(Boolean).length <= 3;
  }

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

  const boldSize = $derived.by(() => {
    const frame = bold;
    void fontTick;
    if (!boldActive || !frame || frame.gap || !frame.text) return 0;
    if (!isShortLine(frame.text)) return 0;
    return fitShortLine(frame.text, viewportW, viewportH);
  });

  /** Lines alternate between the accent's pale and deep background, with ink ~30 L away. */
  const toneIndex = $derived(boldActive ? (bold?.textIndex ?? 0) : (poster?.textIndex ?? 0));
  const toneLight = $derived(toneIndex % 2 === 1);
  const styleBg = $derived(toneLight ? tones.light : tones.dark);
  const styleInk = $derived(toneLight ? tones.onLight : tones.onDark);
  const styleVars = $derived(
    styleActive
      ? `--lyr-bg:${styleBg};--lyr-ink:${styleInk};--lyr-muted:color-mix(in srgb, ${styleInk} 62%, transparent);`
      : '',
  );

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
    // The tint is often already set before the overlay opens; read it straight away.
    refreshAccent();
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

    measureTextZoom();
    // Roboto Condensed and Anton may land after the first frame; measure/relayout once they do.
    const fonts = typeof document !== 'undefined' ? document.fonts : undefined;
    fonts
      ?.load("400 16px 'Roboto Condensed Variable'")
      .then(() => fonts.load("500 16px 'Roboto Condensed Variable'"))
      .then(() => {
        measureCache.clear();
        layoutCache.clear();
        signatureCache.clear();
        measureTextZoom();
        fontTick += 1;
      })
      .catch(() => {});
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
        refreshAccent();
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
      accentProbe?.remove();
      accentProbe = null;
      if (native) void SystemBars.setStyle({ style: SystemBarsStyle.Dark }).catch(() => {});
      window.clearTimeout(raf);
      if (hideTimer) clearTimeout(hideTimer);
      if (closeTimer) clearTimeout(closeTimer);
      energy.lyricsClosed();
    };
  });

  // A new track applies a new tint (and the old one eases out): re-read the accent at once.
  $effect(() => {
    void player.state.current?.id;
    refreshAccent();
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
    void styleActive;
    void toneLight;
    if (!Capacitor.isNativePlatform()) return;
    const light = styleActive ? toneLight : lightPage();
    const apply = (): void => {
      void SystemBars.setStyle({ style: light ? SystemBarsStyle.Light : SystemBarsStyle.Dark }).catch(() => {});
    };
    apply();
    // The accent eases to a new song's colour over ~600 ms; poster/Bold shades swap per line.
    if (styleActive) return;
    const later = setTimeout(apply, 700);
    return () => clearTimeout(later);
  });

  function toggleAccent(): void {
    if (controls) armHide();
    void settings.patch({ lyricsAccent: !accent });
  }

  function setStyle(style: 'classic' | 'bold' | 'poster'): void {
    if (controls) armHide();
    if (style === 'poster' && !lyrics?.wordSynced) return;
    if (style === 'bold' && !lyrics?.synced) return;
    void settings.patch({ lyricsStyle: style });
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
  class:bold={boldActive}
  class:closing
  style={styleVars}
  data-poster-parity={posterActive ? (toneLight ? 'light' : 'dark') : undefined}
  data-bold-parity={boldActive ? (toneLight ? 'light' : 'dark') : undefined}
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
          <!-- A bigger, blurred echo of the line trails each word in, lower right of it. -->
          <div class="lyr-poster-echo" class:still aria-hidden="true">
            {#each poster.layout.words as word, w (w)}
              <span
                class="lyr-poster-echo-word"
                class:sung={poster.words?.[w]?.sung}
                style={wordStyle(word, poster.layout.scale)}
              >{word.text}</span>
            {/each}
          </div>
          <div
            class="lyr-poster-cluster"
            class:zoom={!still}
            style:animation-duration={`${poster.windowMs}ms, 9s`}
            style:animation-delay={`0ms, ${poster.windowMs}ms`}
            style:animation-play-state={player.state.playing ? 'running' : 'paused'}
          >
            {#each poster.layout.words as word, w (w)}
              <span
                class="lyr-poster-word"
                class:sung={poster.words?.[w]?.sung}
                class:pop={!still}
                class:held={word.hold > 0}
                style={wordStyle(word, poster.layout.scale) +
                  (word.hold > 0
                    ? `--hold-ms:${Math.round(word.holdMs)}ms;--hold-spread:${(HOLD_SPREAD * word.hold).toFixed(3)}em;`
                    : '')}
              >{word.text}</span>
            {/each}
          </div>
        {/key}
      {/if}
    </div>
  {:else if bold && boldActive}
    <div class="lyr-bold" data-bold-line={bold.lineIndex}>
      {#if bold.gap}
        <span class="lyr-bold-gap" aria-label="Instrumental">♪</span>
      {:else}
        {#key bold.key}
          <div
            class="lyr-bold-line"
            class:lyr-bold-short={isShortLine(bold.text)}
            class:pop={!still}
            style:font-size={boldSize > 0 ? `${boldSize / textZoom}px` : undefined}
          >{#if bold.words}{#each bold.words as word, w (w)}<span class="lyr-bold-word" class:sung={word.sung}>{word.text}</span>{#if w < bold.words.length - 1}{' '}{/if}{/each}{:else}{bold.text}{/if}</div>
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
    <div class="lyr-full-styles" role="group" aria-label="Lyrics style">
      {#each STYLE_OPTIONS as option (option.value)}
        <button
          class="lyr-full-style-opt"
          class:on={settings.s.lyricsStyle === option.value}
          data-style={option.value}
          aria-label={`${option.label} lyrics`}
          aria-pressed={settings.s.lyricsStyle === option.value}
          disabled={option.value === 'bold'
            ? !lyrics?.synced
            : option.value === 'poster'
              ? !lyrics?.wordSynced
              : false}
          title={option.value === 'bold' && !lyrics?.synced
            ? 'Bold needs synced lyrics'
            : option.value === 'poster' && !lyrics?.wordSynced
              ? 'Poster needs word-synced lyrics'
              : undefined}
          onclick={() => setStyle(option.value)}
        >{option.label}</button>
      {/each}
    </div>
    {#if !lyrics?.wordSynced}
      <span class="lyr-full-style-hint">
        {!lyrics?.synced ? 'Bold and Poster need synced lyrics' : 'Poster needs word-synced lyrics'}
      </span>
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
  .lyr-full.poster,
  .lyr-full.bold {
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
    /* Hold the final size when the line outlasts its window (late next line, slow position
       updates on the phone) instead of snapping back to 1. */
    /* After the line's window a slow drift takes over, so a line held through a long pause keeps
       moving gently instead of standing still. */
    animation:
      lyr-poster-zoom linear forwards,
      lyr-poster-drift ease-in-out infinite alternate;
  }
  @keyframes lyr-poster-zoom {
    from { scale: 1; }
    to { scale: 1.04; }
  }
  @keyframes lyr-poster-drift {
    0% { scale: 1.04; translate: 0 0; rotate: 0deg; }
    50% { scale: 1.075; translate: 0.6% -0.8%; rotate: 0.5deg; }
    100% { scale: 1.06; translate: -0.6% 0.5%; rotate: -0.4deg; }
  }
  .lyr-poster-word {
    position: absolute;
    display: block;
    white-space: nowrap;
    /* line-height: 1 matches the metrics used by the collision layout. */
    line-height: 1;
    letter-spacing: -0.01em;
    opacity: 0;
    font-family: inherit;
  }
  .lyr-poster-ghost-word {
    position: absolute;
    display: block;
    white-space: nowrap;
    line-height: 1;
    letter-spacing: -0.01em;
    font-family: inherit;
  }
  .lyr-poster-word.sung {
    opacity: 1;
  }
  .lyr-poster-word.pop.sung {
    animation: lyr-poster-pop 280ms cubic-bezier(.16, .84, .3, 1);
  }
  /* A held word slowly spreads its letters for exactly as long as it is sung, then stays open. */
  .lyr-poster-word.held.sung {
    letter-spacing: calc(-0.01em + var(--hold-spread, 0em));
  }
  .lyr-poster-word.pop.held.sung {
    animation:
      lyr-poster-pop 280ms cubic-bezier(.16, .84, .3, 1),
      lyr-poster-hold var(--hold-ms, 1s) cubic-bezier(.3, .1, .3, 1) both;
  }
  @keyframes lyr-poster-hold {
    from { letter-spacing: -0.01em; }
    to { letter-spacing: calc(-0.01em + var(--hold-spread, 0em)); }
  }
  /* Each word slides into place from the lower left, sharpening as it lands. It is readable
     almost at once (fast songs need a word every ~150 ms); the motion settles after. */
  @keyframes lyr-poster-pop {
    from { opacity: .3; translate: -0.16em 0.2em; scale: .96; filter: blur(2px); }
    12% { opacity: 1; filter: blur(0.5px); }
    40% { filter: blur(0); }
    to { opacity: 1; translate: 0 0; scale: 1; filter: blur(0); }
  }
  .lyr-poster-echo {
    position: absolute;
    inset: 0;
    z-index: 0;
    pointer-events: none;
    translate: 4% 9%;
    scale: 1.18;
    filter: blur(7px);
    opacity: .42;
  }
  .lyr-poster-echo-word {
    position: absolute;
    display: block;
    white-space: nowrap;
    line-height: 1;
    letter-spacing: -0.01em;
    opacity: 0;
    /* Trails the sharp word a moment later. */
    transition: opacity 420ms ease-out 90ms;
  }
  .lyr-poster-echo-word.sung {
    opacity: 1;
  }
  .lyr-poster-echo.still .lyr-poster-echo-word {
    transition: none;
  }
  @media (prefers-reduced-motion: reduce) {
    .lyr-poster-cluster.zoom,
    .lyr-poster-ghost.fade,
    .lyr-poster-word.pop.sung {
      animation: none;
    }
  }

  /* Bold: one whole line, a hard colour cut per line, words fill in with real times. */
  .lyr-bold {
    position: absolute;
    inset: 0;
    z-index: 1;
    display: flex;
    align-items: center;
    justify-content: center;
    padding: 14% 7.5%;
    text-align: center;
    pointer-events: none;
    color: var(--lyr-ink);
  }
  .lyr-bold-line {
    max-width: 100%;
    font-family: 'Inter Variable', var(--font, system-ui), sans-serif;
    font-weight: 750;
    font-size: clamp(26px, 8vw, 96px);
    line-height: 1.02;
    letter-spacing: -0.03em;
    overflow-wrap: break-word;
    text-wrap: balance;
  }
  .lyr-bold-short {
    font-family: 'Anton', 'Inter Variable', var(--font, system-ui), sans-serif;
    font-weight: 400;
    line-height: 0.96;
    letter-spacing: 0.01em;
    white-space: nowrap;
    text-wrap: nowrap;
    text-transform: uppercase;
  }
  .lyr-bold-gap {
    font-family: 'Inter Variable', var(--font, system-ui), sans-serif;
    font-size: clamp(22px, 5vw, 34px);
    opacity: .6;
  }
  .lyr-bold-line.pop {
    animation: lyr-bold-pop 120ms cubic-bezier(.2, .75, .3, 1) backwards;
  }
  @keyframes lyr-bold-pop {
    from { opacity: 0; transform: scale(.94); }
    to { opacity: 1; transform: scale(1); }
  }
  .lyr-bold-word {
    opacity: .28;
    transition: opacity 90ms linear;
  }
  .lyr-bold-word.sung {
    opacity: 1;
  }
  @media (prefers-reduced-motion: reduce) {
    .lyr-bold-line.pop {
      animation: none;
    }
  }

  /* In-overlay style switch: a compact three-way segmented control. */
  .lyr-full-styles {
    position: absolute;
    top: calc(var(--safe-top) + 16px);
    left: 16px;
    height: 34px;
    padding: 2px;
    display: flex;
    align-items: center;
    gap: 2px;
    border-radius: 999px;
    background: color-mix(in srgb, var(--lyr-ink) 8%, transparent);
    pointer-events: auto;
  }
  .lyr-full-style-opt {
    height: 30px;
    padding: 0 10px;
    border-radius: 999px;
    display: flex;
    align-items: center;
    justify-content: center;
    background: transparent;
    color: var(--lyr-ink);
    font-size: var(--fs-11);
    font-weight: 700;
    letter-spacing: .08em;
    text-transform: uppercase;
    opacity: .6;
  }
  .lyr-full-style-opt.on {
    opacity: 1;
    background: var(--lyr-ink);
    color: var(--lyr-bg);
  }
  .lyr-full-style-opt:disabled {
    opacity: .28;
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
