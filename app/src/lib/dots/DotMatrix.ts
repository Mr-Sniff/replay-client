/**
 * The halftone dot matrix behind Home's hero and the Now-playing screen.
 *
 * One canvas → one rAF loop. Dots sit on a 45° grid, take the colour of the cover pixel beneath
 * them, and size themselves from that pixel's brightness. While music plays the audio levels fold
 * into the picture: every dot breathes together with smoothed loudness — the estimated voice by
 * default on Now playing, the whole mix elsewhere — and each detected beat sends a ring outward
 * from the cover centre (a soft ring every ~2.6 s in quiet passages without beats). Everything is
 * smoothed, so it never snaps.
 */

import { fallbackPalette, type Palette } from '../color';
import { loadCover } from '../images';
import { energy } from '../energy';
import { isDesktop } from '../desktop';

/** How the dots treat the OS reduced-motion preference. */
export type DotMotion = 'system' | 'always' | 'off';

/** What drives the shared dot size: the estimated voice, or the whole song's loudness. */
export type DotFollow = 'voice' | 'whole';

export interface DotMatrixOptions {
  canvas: HTMLCanvasElement;
  /** Distance between dots in CSS pixels. */
  spacing?: number;
  /**
   * 'system' follows prefers-reduced-motion, 'always' animates even when the OS asks for less
   * motion (the desktop default), 'off' keeps the field still.
   */
  motion?: DotMotion;
  /**
   * Dot size driver. 'voice' follows the mid/side vocal estimate when the levels frame carries
   * one; 'whole' (the default here, so other instances keep the old behaviour) follows overall
   * loudness. Now playing passes the user setting explicitly.
   */
  follow?: DotFollow;
  /** Called when the canvas enters or leaves the viewport. */
  onVisibility?: (visible: boolean) => void;
  /**
   * Where the beat waves start, in client coordinates (e.g. the centre of the cover). Read when
   * the dots are (re)built. Defaults to the canvas centre.
   */
  origin?: () => { x: number; y: number } | null;
  /**
   * An opaque element drawn on top of the canvas (the cover), in client coordinates. Dots fully
   * hidden behind it are not painted. Read every 250 ms.
   */
  occluder?: () => DOMRect | null;
  /**
   * Halftone blend into a solid colour at one edge: over a `size`-px strip the cover dots shrink
   * away while dots in `color()` grow until they merge into a solid fill — into the accent plate
   * below the floating panel on a phone ('bottom'), or into the accent plate behind the right-side
   * panels on desktop ('right').
   */
  ramp?: RampOptions;
  /**
   * Map the cover image onto a square in client coordinates instead of stretching it over the
   * whole canvas. Outside the square the nearest cover edge is sampled, so the field still fills.
   * Used on desktop to line the dotted cover up with the cover art. Read when dots are rebuilt.
   */
  coverMap?: () => { x: number; y: number; size: number } | null;
}

export type RampSide = 'bottom' | 'right';

export interface RampOptions {
  side: RampSide;
  /** Ramp thickness in CSS px: strip height for 'bottom', strip width for 'right'. */
  size: number;
  /**
   * 'right' only: width of the solid accent plate measured from the canvas' right edge. The ramp
   * ends exactly where the plate starts.
   */
  inset?: number;
  /** Current accent colour. Called at a limited rate; see draw(). */
  color: () => string;
}

interface Dot {
  x: number;
  y: number;
  r: number;
  ph: number;
  dist: number;
  band: number;
  /** sin/cos of the swell phase, so a frame needs no Math.sin per dot. */
  sw: number;
  cw: number;
}

interface Group {
  css: string;
  dots: Dot[];
}

interface Tone {
  width: number;
  height: number;
  data: Uint8ClampedArray;
}

const ZERO_BANDS = [0, 0, 0, 0, 0, 0, 0, 0];
const TAU = Math.PI * 2;

/** Dot size multipliers at the quietest and loudest moments. */
const BREATHE_MIN = 0.7;
const BREATHE_MAX = 1.3;
/** Loudness percentiles (of the last ~30 s) that map to the smallest and largest dots. */
const LOW_PCT = 0.25;
const HIGH_PCT = 0.9;

/** Vocal rank smoothing: quick enough for syllables, slow enough not to flicker. */
const VOCAL_ATTACK_MS = 80;
const VOCAL_RELEASE_MS = 220;
/** Below this rank the singer is between phrases; after QUIET_SETTLE_MS the dots fully settle. */
const QUIET_RANK = 0.05;
const QUIET_SETTLE_MS = 600;

function parseCssColor(input: string): [number, number, number] | null {
  const value = input.trim();
  if (!value) return null;
  if (value.startsWith('#')) {
    let hex = value.slice(1);
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
    if (hex.length !== 6) return null;
    const n = Number.parseInt(hex, 16);
    if (!Number.isFinite(n)) return null;
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  }
  const match = value.match(/rgba?\(([^)]+)\)/i);
  if (match) {
    const parts = match[1].split(/[\s,/]+/).filter(Boolean).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every((v) => Number.isFinite(v))) {
      return [parts[0], parts[1], parts[2]];
    }
  }
  return null;
}

function mixCss(a: string, b: string, t: number): string {
  const A = parseCssColor(a);
  const B = parseCssColor(b);
  if (!A || !B) return t < 0.5 ? a : b;
  const c = A.map((v, i) => Math.round(v + (B[i] - v) * t));
  return `rgb(${c[0]}, ${c[1]}, ${c[2]})`;
}

function clamp(v: number, a: number, b: number): number {
  return Math.max(a, Math.min(b, v));
}

function makeFallback(seed: string): HTMLCanvasElement {
  const pal: Palette = fallbackPalette(seed || 'replay');
  const c = document.createElement('canvas');
  c.width = 64;
  c.height = 64;
  const g = c.getContext('2d');
  if (!g) return c;
  const bg = g.createLinearGradient(0, 0, 64, 64);
  bg.addColorStop(0, pal.dark);
  bg.addColorStop(0.55, pal.second);
  bg.addColorStop(1, pal.vivid);
  g.fillStyle = bg;
  g.fillRect(0, 0, 64, 64);
  const glow = g.createRadialGradient(44, 22, 2, 44, 22, 42);
  glow.addColorStop(0, pal.vivid);
  glow.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = glow;
  g.fillRect(0, 0, 64, 64);
  return c;
}

function isCanvasSource(source: CanvasImageSource): source is HTMLCanvasElement {
  return typeof HTMLCanvasElement !== 'undefined' && source instanceof HTMLCanvasElement;
}

export class DotMatrix {
  private canvas: HTMLCanvasElement;
  private ctx: CanvasRenderingContext2D | null;
  private spacing: number;
  private onVisibility?: (visible: boolean) => void;
  private origin?: () => { x: number; y: number } | null;
  private occluder?: () => DOMRect | null;
  private coverMap?: () => { x: number; y: number; size: number } | null;
  /** Occluded box in canvas coordinates (already inset), or null. */
  private occ: { l: number; t: number; r: number; b: number } | null = null;
  private occTs = 0;
  private rampColorTs = 0;
  /** Until this time the accent may be fading, so the ramp re-reads it every frame. */
  private rampHotUntil = 0;
  private ramp?: { side: RampSide; size: number; inset: number; color: () => string };
  private rampDots: { x: number; y: number; t: number }[] = [];
  private rampColor = '';
  private rampColorAge = 0;

  private groups: Group[] = [];
  private prevGroups: Group[] = [];
  private prevRampDots: { x: number; y: number; t: number }[] = [];
  private prevRampColor = '';
  /** 0 → new cover fading in, 1 → no crossfade in progress. */
  private blend = 1;
  private W = 0;
  private H = 0;
  private dpr = 1;
  private coverKey = '';
  private coverUrl = '';
  private buildToken = 0;

  private raf = 0;
  private lastFrame = 0;
  private drawn = false;
  private visible = typeof IntersectionObserver === 'undefined';
  private suspended = false;
  private docVisible = typeof document === 'undefined' || document.visibilityState !== 'hidden';
  private destroyed = false;
  private reduced = false;
  private motion: DotMotion = 'system';
  private systemReduced = false;

  private playing = false;
  /** The settled still frame is on screen; the loop is parked until syncLoop() wakes it. */
  private parkedFrameDrawn = false;
  private amp = 0;
  private rms = 0;
  private bands = [...ZERO_BANDS];
  /** Smoothed loudness (time constant ~300 ms) so the base motion never twitches. */
  private rmsS = 0;
  /* Loudness history (dB, last ~30 s at ~30 Hz) and its percentile range, see loudnessRange(). */
  private dbHist = new Float32Array(900);
  private dbCount = 0;
  private dbPos = 0;
  private dbLo = -30;
  private dbHi = -10;
  private rangeTs = 0;
  /** Voice estimate from the levels frame; NaN while the player does not provide one. */
  private vocal = Number.NaN;
  /** Its own 30 s dB history and percentile range, mirroring the loudness ranking. */
  private vocalHist = new Float32Array(900);
  private vocalCount = 0;
  private vocalPos = 0;
  private vocalLo = -30;
  private vocalHi = -10;
  private vocalS = 0;
  private quietSince = 0;
  private follow: DotFollow = 'whole';
  private bassS = 0;
  /** Beat waves in flight: progress 0..1 and strength. */
  private rings: { p: number; s: number }[] = [];
  private lastRingTs = 0;

  private observer: IntersectionObserver | null = null;
  private resizeObserver: ResizeObserver | null = null;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  private onDocVisibility = (): void => {
    this.docVisible = document.visibilityState !== 'hidden';
    this.syncLoop();
  };
  private onResize = (): void => {
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      if (this.coverUrl) void this.rebuild();
    }, 160);
  };

  constructor(opts: DotMatrixOptions) {
    this.canvas = opts.canvas;
    this.ctx = this.canvas.getContext('2d');
    this.spacing = opts.spacing ?? 10;
    this.onVisibility = opts.onVisibility;
    this.origin = opts.origin;
    this.occluder = opts.occluder;
    this.coverMap = opts.coverMap;
    this.ramp = opts.ramp ? { ...opts.ramp, inset: opts.ramp.inset ?? 0 } : undefined;
    this.dpr = Math.min(1.5, Math.max(1, window.devicePixelRatio || 1));
    this.motion = opts.motion ?? 'system';
    this.follow = opts.follow ?? 'whole';
    try {
      this.systemReduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      this.systemReduced = false;
    }
    this.reduced = this.computeReduced();

    if (typeof IntersectionObserver !== 'undefined') {
      this.observer = new IntersectionObserver(
        (entries) => {
          const next = entries.some((entry) => entry.isIntersecting);
          if (next === this.visible) return;
          this.visible = next;
          this.onVisibility?.(next);
          this.syncLoop();
        },
        { threshold: 0.01 },
      );
      this.observer.observe(this.canvas);
    }
    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => this.onResize());
      this.resizeObserver.observe(this.canvas);
    } else {
      window.addEventListener('resize', this.onResize);
    }
    document.addEventListener('visibilitychange', this.onDocVisibility);
  }

  /** Load a cover and rebuild the dot field. Passing the same key again is a no-op. */
  async setCover(url: string, key = url): Promise<void> {
    const nextKey = `${key}|${this.spacing}`;
    if (nextKey === this.coverKey && this.hasContent()) return;
    const token = ++this.buildToken;
    this.coverKey = nextKey;
    this.coverUrl = url;
    const cover = url ? await loadCover(url) : null;
    if (token !== this.buildToken) return;
    this.build(cover ? cover.img : null, key);
  }

  private async rebuild(): Promise<void> {
    const token = ++this.buildToken;
    const cover = this.coverUrl ? await loadCover(this.coverUrl) : null;
    if (token !== this.buildToken) return;
    this.build(cover ? cover.img : null, this.coverKey);
  }

  setPlaying(playing: boolean): void {
    this.playing = playing;
    this.syncLoop();
  }

  private computeReduced(): boolean {
    if (this.motion === 'off') return true;
    if (this.motion === 'always') return false;
    return this.systemReduced;
  }

  /** Change the reduced-motion policy live (Settings → Background animation). */
  setMotion(motion: DotMotion): void {
    if (this.motion === motion) return;
    this.motion = motion;
    const reduced = this.computeReduced();
    if (reduced === this.reduced) return;
    this.reduced = reduced;
    if (reduced) {
      // Settle the field instead of freezing whatever frame happened to be on screen.
      this.rings = [];
      this.amp = 0;
      this.blend = 1;
      this.lastFrame = 0;
      this.drawn = false;
    }
    this.syncLoop();
  }

  /** Change what drives the dot size live (Settings → Dots follow). */
  setFollow(follow: DotFollow): void {
    if (this.follow === follow) return;
    this.follow = follow;
    this.quietSince = 0;
  }

  /** Stop the loop while another full-screen layer covers this canvas. */
  setSuspended(suspended: boolean): void {
    if (this.suspended === suspended) return;
    this.suspended = suspended;
    this.syncLoop();
  }

  setLevels(levels: { rms: number; bands: number[]; beat: boolean; vocal?: number }): void {
    this.rms = clamp(levels.rms, 0, 1);
    if (this.playing && this.rms > 1e-4) {
      this.dbHist[this.dbPos] = 20 * Math.log10(this.rms);
      this.dbPos = (this.dbPos + 1) % this.dbHist.length;
      this.dbCount = Math.min(this.dbCount + 1, this.dbHist.length);
    }
    this.vocal = typeof levels.vocal === 'number' ? clamp(levels.vocal, 0, 1) : Number.NaN;
    if (this.playing && Number.isFinite(this.vocal) && this.vocal > 1e-4) {
      this.vocalHist[this.vocalPos] = 20 * Math.log10(this.vocal);
      this.vocalPos = (this.vocalPos + 1) % this.vocalHist.length;
      this.vocalCount = Math.min(this.vocalCount + 1, this.vocalHist.length);
    }
    for (let i = 0; i < 8; i++) this.bands[i] = clamp(levels.bands[i] ?? 0, 0, 1);
    if (levels.beat && this.playing) this.spawnRing(0.55 + 0.55 * ((this.bands[0] + this.bands[1]) / 2));
  }

  /** Percentile range for a dB history: LOW_PCT maps to the bottom, HIGH_PCT to the top. */
  private rangeFor(hist: Float32Array, count: number): { lo: number; hi: number } | null {
    if (count < 20) return null;
    const sorted = Array.from(hist.subarray(0, count)).sort((a, b) => a - b);
    const at = (pct: number): number => sorted[Math.min(sorted.length - 1, Math.floor(pct * sorted.length))];
    const lo = at(LOW_PCT);
    return { lo, hi: Math.max(at(HIGH_PCT), lo + 1.5) };
  }

  /**
   * Recompute the loudness range from the history: the LOW_PCT percentile maps to the smallest dots,
   * HIGH_PCT to the largest. Ranking against the music itself (rather than its recent peak) keeps
   * the time spent at each extreme the same for heavily compressed and dynamic songs.
   */
  private loudnessRange(): void {
    const range = this.rangeFor(this.dbHist, this.dbCount);
    if (!range) return;
    this.dbLo = range.lo;
    this.dbHi = range.hi;
  }

  /** The same ranking for the vocal estimate, so phrases sit at a consistent size. */
  private vocalRange(): void {
    const range = this.rangeFor(this.vocalHist, this.vocalCount);
    if (!range) return;
    this.vocalLo = range.lo;
    this.vocalHi = range.hi;
  }

  private spawnRing(strength: number): void {
    this.lastRingTs = performance.now();
    this.rings.push({ p: 0, s: clamp(strength, 0.2, 1.1) });
    if (this.rings.length > 4) this.rings.shift();
  }

  destroy(): void {
    this.destroyed = true;
    this.buildToken++;
    cancelAnimationFrame(this.raf);
    this.raf = 0;
    this.observer?.disconnect();
    this.resizeObserver?.disconnect();
    window.removeEventListener('resize', this.onResize);
    document.removeEventListener('visibilitychange', this.onDocVisibility);
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
  }

  /** A (near-)black cover yields no cover dots, but the accent ramp must still be drawn. */
  private hasContent(): boolean {
    return this.groups.length > 0 || this.rampDots.length > 0;
  }

  private build(source: CanvasImageSource | null, seed: string): void {
    const rect = this.canvas.getBoundingClientRect();
    const W = Math.max(1, Math.round(rect.width || this.canvas.clientWidth || 360));
    const H = Math.max(1, Math.round(rect.height || this.canvas.clientHeight || 360));
    this.W = W;
    this.H = H;
    this.canvas.width = Math.round(W * this.dpr);
    this.canvas.height = Math.round(H * this.dpr);

    // With coverMap the dots show the cover itself, so sample it square instead of cropping it to
    // the canvas aspect (which is only right for the stretched-over-the-canvas mobile mapping).
    const tone = this.sampleTone(source ?? makeFallback(seed), W, H, Boolean(this.coverMap));
    const hadGroups = this.hasContent();
    if (hadGroups && !this.reduced) {
      this.prevGroups = this.groups;
      this.prevRampDots = this.rampDots;
      this.prevRampColor = this.rampColor || this.ramp?.color() || '#ffffff';
      this.blend = 0;
    } else {
      this.prevGroups = [];
      this.prevRampDots = [];
      this.prevRampColor = '';
      this.blend = 1;
    }
    this.groups = this.makeDots(tone, W, H);
    this.drawn = false;
    this.rampHotUntil = performance.now() + 2000;
    this.occTs = 0;
    this.amp = this.playing && !this.reduced ? 1 : 0;
    this.syncLoop();
    if (this.reduced) this.draw(0, 16);
  }

  private sampleTone(source: CanvasImageSource, W: number, H: number, square = false): Tone {
    const tw = 120;
    const th = square ? tw : Math.max(1, Math.round((tw * H) / W));
    const c = document.createElement('canvas');
    c.width = tw;
    c.height = th;
    const g = c.getContext('2d', { willReadFrequently: true });
    if (!g) {
      return { width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255]) };
    }
    const iw =
      (source as HTMLImageElement).naturalWidth ||
      (source as HTMLCanvasElement).width ||
      1;
    const ih =
      (source as HTMLImageElement).naturalHeight ||
      (source as HTMLCanvasElement).height ||
      1;
    const scale = Math.max(tw / iw, th / ih);
    const dw = iw * scale;
    const dh = ih * scale;
    g.imageSmoothingQuality = 'high';
    try {
      g.drawImage(source, (tw - dw) / 2, (th - dh) / 2, dw, dh);
    } catch {
      const fallback = makeFallback(this.coverUrl || 'replay');
      g.drawImage(fallback, 0, 0, tw, th);
    }
    try {
      return { width: tw, height: th, data: g.getImageData(0, 0, tw, th).data };
    } catch {
      const fallback = makeFallback(this.coverUrl || 'replay');
      g.drawImage(fallback, 0, 0, tw, th);
      try {
        return { width: tw, height: th, data: g.getImageData(0, 0, tw, th).data };
      } catch {
        return { width: 1, height: 1, data: new Uint8ClampedArray([0, 0, 0, 255]) };
      }
    }
  }

  private makeDots(tone: Tone, W: number, H: number): Group[] {
    const spacing = this.spacing;
    const cos = Math.cos(Math.PI / 4);
    const sin = Math.sin(Math.PI / 4);
    const n = Math.ceil(Math.hypot(W, H) / spacing) + 2;
    const ramp = this.ramp;
    // Ramp geometry in canvas coordinates. 'bottom' is a strip above the phone's floating panel;
    // 'right' is a vertical strip that ends at the left edge of the desktop accent plate.
    const rampTop = ramp?.side === 'bottom' ? Math.max(0, H - ramp.size) : H;
    const plateLeft = ramp?.side === 'right' ? Math.max(0, W - ramp.inset) : W;
    const rampLeft = ramp?.side === 'right' ? Math.max(0, plateLeft - ramp.size) : W;
    const rampDots: { x: number; y: number; t: number }[] = [];
    let ox = W / 2;
    let oy = H / 2;
    const o = this.origin?.();
    if (o) {
      const rect = this.canvas.getBoundingClientRect();
      ox = clamp(o.x - rect.left, 0, W);
      oy = clamp(o.y - rect.top, 0, H);
    }
    // Normalise by the farthest corner so waves reach every edge.
    const maxDist =
      Math.max(Math.hypot(ox, oy), Math.hypot(W - ox, oy), Math.hypot(ox, H - oy), Math.hypot(W - ox, H - oy)) || 1;
    const groups = new Map<number, Group>();

    // Desktop maps the cover onto a square around the cover element. Outside it, clamping u/v to
    // 0..1 samples the nearest cover edge, so the field never runs out of tone.
    const cover = this.coverMap?.();
    let map: { left: number; top: number; size: number } | null = null;
    if (cover && cover.size > 1) {
      const rect = this.canvas.getBoundingClientRect();
      map = {
        left: cover.x - rect.left - cover.size / 2,
        top: cover.y - rect.top - cover.size / 2,
        size: cover.size,
      };
    }

    const sample = (x: number, y: number, channel: number): number => {
      const u = map ? clamp((x - map.left) / map.size, 0, 1) : x / W;
      const v = map ? clamp((y - map.top) / map.size, 0, 1) : y / H;
      const sx = clamp(Math.round(u * tone.width), 1, tone.width - 2);
      const sy = clamp(Math.round(v * tone.height), 1, tone.height - 2);
      let sum = 0;
      for (let oy = -1; oy <= 1; oy++) {
        for (let ox = -1; ox <= 1; ox++) {
          sum += tone.data[((sy + oy) * tone.width + (sx + ox)) * 4 + channel];
        }
      }
      return sum / 9;
    };

    for (let v = -n; v <= n; v++) {
      for (let u = -n; u <= n; u++) {
        const x = W / 2 + (u * cos - v * sin) * spacing;
        const y = H / 2 + (u * sin + v * cos) * spacing;
        if (ramp?.side === 'bottom') {
          if (y >= rampTop - spacing && x > -spacing && x < W + spacing && y < H + spacing) {
            rampDots.push({ x, y, t: clamp((y - rampTop) / Math.max(1, H - rampTop), 0, 1) });
          }
        } else if (ramp?.side === 'right') {
          if (x >= rampLeft - spacing && x <= plateLeft && y > -spacing && y < H + spacing) {
            rampDots.push({
              x,
              y,
              t: clamp((x - rampLeft) / Math.max(1, plateLeft - rampLeft), 0, 1),
            });
          }
        }
        if (x < 2 || x > W - 2 || y < 2 || y > H - 2) continue;
        // Dots beneath the solid accent plate are never visible: skip them like an occluder.
        if (ramp?.side === 'right' && x > plateLeft) continue;
        const r = sample(x, y, 0);
        const g = sample(x, y, 1);
        const b = sample(x, y, 2);
        const lum = (r * 0.2126 + g * 0.7152 + b * 0.0722) / 255;
        if (lum < 0.035) continue;
        const dist = Math.hypot(x - ox, y - oy) / maxDist;
        const base = clamp(spacing * 0.5 * Math.sqrt(lum), 0.4, spacing * 0.52);
        const gx = Math.round(r) >> 5;
        const gy = Math.round(g) >> 5;
        const gz = Math.round(b) >> 5;
        const gkey = (gx << 10) | (gy << 5) | gz;
        let group = groups.get(gkey);
        if (!group) {
          group = { css: '', dots: [] };
          groups.set(gkey, group);
        }
        group.css = `rgb(${Math.round(r)},${Math.round(g)},${Math.round(b)})`;
        // Fade the cover dots out across the ramp (bottom or right).
        // Cover dots are gone by 55% into the ramp; accent dots take over from there.
        let fade = 1;
        if (ramp?.side === 'bottom' && rampTop < H) {
          fade = clamp((H - y) / ((H - rampTop) * 0.55) - 0.82, 0, 1);
        } else if (ramp?.side === 'right' && plateLeft > rampLeft) {
          fade = clamp((plateLeft - x) / ((plateLeft - rampLeft) * 0.55) - 0.82, 0, 1);
        }
        if (base * fade < 0.3) continue;
        group.dots.push({
          x,
          y,
          r: base * fade,
          ph: x * 0.018 + y * 0.028,
          dist,
          band: Math.min(7, Math.floor(dist * 8)),
          sw: Math.sin(dist * 7),
          cw: Math.cos(dist * 7),
        });
      }
    }

    this.rampDots = this.ramp ? rampDots.filter((d) => d.t > 0) : [];
    const out: Group[] = [];
    groups.forEach((group) => {
      if (group.dots.length) out.push(group);
    });
    return out;
  }

  private syncLoop(): void {
    if (this.destroyed) return;
    // Any change (play state, cover, size, visibility) redraws at least once before parking.
    this.parkedFrameDrawn = false;
    const shouldRun = this.visible && this.docVisible && !this.suspended && this.hasContent();
    if (!shouldRun || this.reduced) {
      cancelAnimationFrame(this.raf);
      this.raf = 0;
      if (shouldRun && this.reduced && !this.drawn) this.draw(0, 16);
      return;
    }
    if (!this.raf) {
      this.raf = requestAnimationFrame(this.frame);
    }
  }

  private frame = (ts: number): void => {
    this.raf = 0;
    if (this.destroyed || !this.visible || !this.docVisible || this.reduced || this.suspended) return;
    // 30 fps with steady pacing on 60/90/120 Hz screens: the dots move slowly, and half the
    // frames halve the CPU. Once paused and settled only the very slow idle swell moves, so
    // ~10 fps looks the same.
    const settled = !this.playing && this.amp === 0 && this.blend >= 1 && this.rings.length === 0;
    // Paused and settled: draw one still frame, then stop the loop until something changes.
    // The slow idle swell isn't worth a CPU wake-up every frame (battery report: most CPU went to
    // the open-but-idle app).
    // The desktop is plugged in: it keeps the slow idle swell at ~10 fps instead of parking.
    if (settled && this.parkedFrameDrawn && !isDesktop) return;
    const since = ts - this.lastFrame;
    if (since >= (settled && isDesktop ? 100 : this.slow ? 48 : 30)) {
      const delta = this.lastFrame ? Math.min(since, 100) : 33;
      const step = this.slow ? 50 : 33.33;
      this.lastFrame = since > 100 ? ts : this.lastFrame + step * Math.max(1, Math.floor(since / step));
      const t0 = performance.now();
      this.draw(ts, delta);
      if (!settled) this.measureCost(performance.now() - t0);
      if (settled && !isDesktop) {
        this.parkedFrameDrawn = true;
        return;
      }
    }
    this.raf = requestAnimationFrame(this.frame);
  };

  /**
   * Adaptive quality for weaker machines (e.g. a laptop on its integrated GPU): when frames cost
   * more than ~14 ms on average, first drop the canvas to 1x pixels, then to 20 fps.
   */
  private slow = false;
  private costAvg = 0;
  private costFrames = 0;

  private measureCost(ms: number): void {
    this.costAvg = this.costFrames === 0 ? ms : this.costAvg * 0.95 + ms * 0.05;
    this.costFrames += 1;
    if (this.costFrames < 60 || this.costAvg < 14) return;
    this.costFrames = 0;
    if (this.dpr > 1) {
      this.dpr = 1;
      void this.rebuild();
    } else if (!this.slow) {
      this.slow = true;
    }
  }

  private draw(ts: number, delta: number): void {
    const ctx = this.ctx;
    if (!ctx || !this.hasContent()) return;
    const W = this.W;
    const H = this.H;

    ctx.setTransform(this.dpr, 0, 0, this.dpr, 0, 0);
    ctx.fillStyle = '#0b0b0e';
    ctx.fillRect(0, 0, W, H);

    const dt = clamp(delta, 0, 100);
    const target = this.playing && !this.reduced ? 1 : 0;
    // Time-based easing so the look is identical at 30, 60 or 120 Hz.
    const ease = (tau: number): number => 1 - Math.exp(-dt / tau);
    this.amp += (target - this.amp) * ease(450);
    if (Math.abs(target - this.amp) < 0.002) this.amp = target;
    // Raw RMS of real music is small (≈0.05–0.3), so normalise it against a slowly decaying peak:
    // loud parts reach ~1 whatever the mastering level.
    const now = performance.now();
    const hasVocal = Number.isFinite(this.vocal);
    if (now - this.rangeTs > 500) {
      this.rangeTs = now;
      this.loudnessRange();
      if (hasVocal) this.vocalRange();
    }
    const db = 20 * Math.log10(Math.max(this.rms, 1e-4));
    this.rmsS += (clamp((db - this.dbLo) / (this.dbHi - this.dbLo), 0, 1) - this.rmsS) * ease(140);
    this.bassS += ((this.bands[0] + this.bands[1]) / 2 - this.bassS) * ease(90);

    // With a voice estimate, size the dots from the singing instead of the whole mix (which
    // instruments can hold up). Its own 30 s percentile rank keeps phrases at a consistent size;
    // a faster attack/release than the overall loudness makes syllables visible.
    let level = this.rmsS;
    if (hasVocal) {
      const vocalDb = 20 * Math.log10(Math.max(this.vocal, 1e-4));
      const vocalTarget = clamp((vocalDb - this.vocalLo) / (this.vocalHi - this.vocalLo), 0, 1);
      const vocalTau = vocalTarget > this.vocalS ? VOCAL_ATTACK_MS : VOCAL_RELEASE_MS;
      this.vocalS += (vocalTarget - this.vocalS) * ease(vocalTau);
      if (this.follow === 'voice') {
        level = this.vocalS;
        // Between phrases the rank sits at the floor of its history; after a short hold let the
        // dots fully settle instead of hovering at a mid size.
        if (vocalTarget <= QUIET_RANK) {
          if (!this.quietSince) this.quietSince = now;
          else if (now - this.quietSince > QUIET_SETTLE_MS) level = 0;
        } else {
          this.quietSince = 0;
        }
      } else {
        this.quietSince = 0;
      }
    } else {
      this.quietSince = 0;
    }

    // Passages where no beat is detected still get a regular soft wave.
    if (this.playing && ts > 0 && performance.now() - this.lastRingTs > 1600 && this.rmsS > 0.15) {
      this.spawnRing(0.4 + 0.4 * this.rmsS);
    }
    for (const ring of this.rings) ring.p += dt / 1250;
    while (this.rings.length && this.rings[0].p >= 1) this.rings.shift();

    const t = this.reduced ? 0 : ts / 1000;
    const amp = this.amp;
    const idle = 1 - amp;
    // Uniform, smooth breathing from loudness: every dot moves together, nothing jitters.
    // Where this moment ranks among the last ~30 s: quietest LOW_PCT → smallest dots, loudest
    // (1 - HIGH_PCT) → largest. Bass adds a small kick on top.
    const breathe = 1 + amp * (BREATHE_MIN + (BREATHE_MAX - BREATHE_MIN) * level - 1 + 0.08 * this.bassS);
    const rings = this.rings;
    if (now - this.occTs > 250) {
      this.occTs = now;
      this.occ = this.readOccluder();
    }

    if (this.blend < 1) this.blend = Math.min(1, this.blend + dt / 600);
    const blending = this.blend < 1;

    // Crossfade from the old cover's dots to the new ones: draw both fields with alpha for 600 ms.
    if (blending && this.prevGroups.length) {
      ctx.globalAlpha = 1 - this.blend;
      this.paintGroups(this.prevGroups, t, amp, idle, breathe, rings);
    }
    ctx.globalAlpha = blending ? this.blend : 1;
    this.paintGroups(this.groups, t, amp, idle, breathe, rings);
    ctx.globalAlpha = 1;

    if (this.ramp && this.rampDots.length) {
      const ramp = this.ramp;
      // The ramp must match the accent plate under the panel exactly, including while the accent
      // fades between songs. --tint-1 is a registered <color> property with a CSS transition, so
      // reading it every frame returns the same in-between colour the plate is showing. No
      // separate blending here: one clock, one colour.
      // Reading it means a style recalculation, so only every frame while the accent may be
      // fading after a song change (or while the cover crossfade runs), otherwise twice a second.
      if (blending || now < this.rampHotUntil || now - this.rampColorTs > 500 || !this.rampColor) {
        this.rampColorTs = now;
        this.rampColor = ramp.color() || this.rampColor || '#ffffff';
      }
      const full = this.spacing * 0.74; // on a 45° grid this radius closes the gaps
      ctx.globalAlpha = 1;
      ctx.fillStyle = this.rampColor;
      ctx.beginPath();
      for (const d of this.rampDots) {
        const r = full * Math.min(1, d.t * 1.05);
        if (r < 0.3) continue;
        ctx.moveTo(d.x + r, d.y);
        ctx.arc(d.x, d.y, r, 0, TAU);
      }
      ctx.fill();
      // Seam into the solid plate: a hairline of accent where the ramp ends.
      if (ramp.side === 'bottom') {
        ctx.fillRect(0, H - 1.5, W, 1.5);
      } else {
        const plateLeft = W - ramp.inset;
        ctx.fillRect(plateLeft - 1.5, 0, 1.5, H);
      }
    }

    if (!blending && (this.prevGroups.length || this.prevRampDots.length)) {
      this.prevGroups = [];
      this.prevRampDots = [];
      this.prevRampColor = '';
    }
    this.drawn = true;
    // WebView-side cost: one increment per painted frame, plus the visible time for the battery
    // breakdown. Paused/settled frames are charged separately because they run at ~10 fps.
    const settled = !this.playing && this.amp === 0 && this.blend >= 1 && this.rings.length === 0;
    energy.dotFrame(settled);
  }

  /** The occluder's box in canvas coordinates, inset so no dot that peeks out is skipped. */
  private readOccluder(): { l: number; t: number; r: number; b: number } | null {
    const box = this.occluder?.();
    if (!box || box.width < 40 || box.height < 40) return null;
    const c = this.canvas.getBoundingClientRect();
    // Largest dot radius (~spacing·0.52·1.9 with breathing and a wave) plus the rounded corner's
    // diagonal cut-in.
    const inset = this.spacing * 1.1 + 8;
    const l = box.left - c.left + inset;
    const t = box.top - c.top + inset;
    const r = box.right - c.left - inset;
    const b = box.bottom - c.top - inset;
    return r > l && b > t ? { l, t, r, b } : null;
  }

  /**
   * One path and one fill per colour group: thousands of separate fill() calls made phones stutter.
   * Covers both the current and the outgoing dot field during a crossfade.
   */
  private paintGroups(
    groups: Group[],
    t: number,
    amp: number,
    idle: number,
    breathe: number,
    rings: { p: number; s: number }[],
  ): void {
    const ctx = this.ctx;
    if (!ctx) return;
    const occ = this.occ;
    // sin(a - b) = sin a·cos b − cos a·sin b, with sin a / cos a stored per dot.
    const swell = 0.025 * amp + 0.015 * idle;
    const sb = Math.sin(t * 0.7) * swell;
    const cb = Math.cos(t * 0.7) * swell;
    for (const group of groups) {
      ctx.fillStyle = group.css;
      ctx.beginPath();
      for (const dot of group.dots) {
        if (occ && dot.x > occ.l && dot.x < occ.r && dot.y > occ.t && dot.y < occ.b) continue;
        // A slow swell travelling outward, spatially smooth (depends only on distance).
        let scale = breathe + dot.sw * cb - dot.cw * sb;
        for (let i = 0; i < rings.length; i++) {
          const ring = rings[i];
          const d = dot.dist - ring.p * 1.1;
          // Beyond ±0.25 the Gaussian is < 1e-4: skip the exp.
          if (d > 0.25 || d < -0.25) continue;
          scale += amp * ring.s * (1 - ring.p) * 0.6 * Math.exp(-(d * d) / 0.0065);
        }
        const r = dot.r * scale;
        if (r < 0.28) continue;
        ctx.moveTo(dot.x + r, dot.y);
        ctx.arc(dot.x, dot.y, r, 0, TAU);
      }
      ctx.fill();
    }
  }
}
