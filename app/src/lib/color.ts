/**
 * Colour maths for the 3f "halftone print" interface.
 *
 * The tint variables are derived from the dominant colours of the current cover, exactly like the
 * prototype: a vivid ink, a second ink, a dark ground and readable text colours on top.
 */

export interface Palette {
  dominant: string;
  vivid: string;
  second: string;
  dark: string;
}

export const INK_GROUND = '#0b0b0e';

export function clamp(v: number, a: number, b: number): number {
  return Math.max(a, Math.min(b, v));
}

export function hexToRgb(h: string): [number, number, number] {
  let x = h.replace('#', '');
  if (x.length === 3) {
    x = x
      .split('')
      .map((c) => c + c)
      .join('');
  }
  const n = Number.parseInt(x, 16);
  if (!Number.isFinite(n)) return [58, 58, 66];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

export function rgbToHex(arr: number[]): string {
  return (
    '#' +
    arr
      .map((v) => Math.round(clamp(v, 0, 255)).toString(16).padStart(2, '0'))
      .join('')
  );
}

export function mix(a: string, b: string, t: number): string {
  const A = hexToRgb(a);
  const B = hexToRgb(b);
  return rgbToHex(A.map((v, i) => v + (B[i] - v) * t));
}

export function luminance(hex: string): number {
  const rgb = hexToRgb(hex).map((v) => {
    v /= 255;
    return v <= 0.03928 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
  });
  return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
}

export function contrast(a: string, b: string): number {
  const l1 = luminance(a);
  const l2 = luminance(b);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return (hi + 0.05) / (lo + 0.05);
}

export function tintInk(hex: string): string {
  let c = hex;
  for (let i = 0; i < 24 && contrast(c, INK_GROUND) < 6; i++) c = mix(c, '#ffffff', 0.08);
  return c;
}

export function onTint(hex: string): string {
  return contrast(hex, INK_GROUND) >= contrast(hex, '#ffffff') ? INK_GROUND : '#ffffff';
}

export function onTintSoft(bg: string, ink: string): string {
  let out = ink;
  for (let i = 1; i <= 12; i++) {
    const next = mix(ink, bg, i * 0.05);
    if (contrast(next, bg) >= 4.6) out = next;
    else break;
  }
  return out;
}

export function boostSat(hex: string, amount: number): string {
  const rgb = hexToRgb(hex);
  const mx = Math.max(rgb[0], rgb[1], rgb[2]);
  const mn = Math.min(rgb[0], rgb[1], rgb[2]);
  const gray = (mx + mn) / 2;
  return rgbToHex(rgb.map((v) => gray + (v - gray) * amount));
}

export function hueOf(hex: string): number | null {
  const rgb = hexToRgb(hex);
  const r = rgb[0] / 255;
  const g = rgb[1] / 255;
  const b = rgb[2] / 255;
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const d = mx - mn;
  if (d < 0.06) return null;
  let h: number;
  if (mx === r) h = ((g - b) / d) % 6;
  else if (mx === g) h = (b - r) / d + 2;
  else h = (r - g) / d + 4;
  return (h * 60 + 360) % 360;
}

function hslToHex(h: number, s: number, l: number): string {
  const hue = ((h % 360) + 360) % 360;
  const sat = clamp(s, 0, 1);
  const light = clamp(l, 0, 1);
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;
  let rgb: [number, number, number];
  if (hue < 60) rgb = [c, x, 0];
  else if (hue < 120) rgb = [x, c, 0];
  else if (hue < 180) rgb = [0, c, x];
  else if (hue < 240) rgb = [0, x, c];
  else if (hue < 300) rgb = [x, 0, c];
  else rgb = [c, 0, x];
  return rgbToHex(rgb.map((v) => (v + m) * 255));
}

/** Re-light a hex in HSL, keeping its hue (and at least `minSat` saturation). */
export function atLightness(hex: string, light: number, minSat = 0): string {
  const [r, g, b] = hexToRgb(hex).map((v) => v / 255);
  const mx = Math.max(r, g, b);
  const mn = Math.min(r, g, b);
  const d = mx - mn;
  const l = (mx + mn) / 2;
  let h = 0;
  let s = 0;
  if (d > 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (mx === r) h = ((g - b) / d) % 6;
    else if (mx === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
  }
  return hslToHex(h, Math.max(s, minSat), light);
}

export function seedOf(str: string): number {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Deterministic cover-less palette, so the UI still has a colour identity. */
export function fallbackPalette(seed: string): Palette {
  const n = seedOf(seed);
  const hue = n % 360;
  const vivid = hslToHex(hue, 0.58, 0.58);
  const second = hslToHex(hue + 46, 0.52, 0.42);
  const dark = hslToHex(hue + 14, 0.34, 0.16);
  return { dominant: second, vivid, second, dark };
}

/** Read the dominant / vivid / second / dark colours out of a drawn cover. */
export function extractPalette(img: CanvasImageSource): Palette {
  const S = 160;
  const c = document.createElement('canvas');
  c.width = S;
  c.height = S;
  const g = c.getContext('2d', { willReadFrequently: true });
  if (!g) return fallbackPalette('cover');
  let data: Uint8ClampedArray;
  try {
    g.imageSmoothingQuality = 'high';
    g.drawImage(img, 0, 0, S, S);
    data = g.getImageData(0, 0, S, S).data;
  } catch {
    return fallbackPalette('cover');
  }

  const buckets = new Map<number, { n: number; r: number; g: number; b: number }>();
  for (let i = 0; i < data.length; i += 4) {
    const r = data[i];
    const gg = data[i + 1];
    const b = data[i + 2];
    const key = ((r >> 4) << 8) | ((gg >> 4) << 4) | (b >> 4);
    let v = buckets.get(key);
    if (!v) {
      v = { n: 0, r: 0, g: 0, b: 0 };
      buckets.set(key, v);
    }
    v.n++;
    v.r += r;
    v.g += gg;
    v.b += b;
  }

  const list: { hex: string; L: number; sat: number; n: number }[] = [];
  buckets.forEach((v) => {
    if (v.n < 6) return;
    const rgb = [v.r / v.n, v.g / v.n, v.b / v.n];
    const hex = rgbToHex(rgb);
    const mx = Math.max(rgb[0], rgb[1], rgb[2]);
    const mn = Math.min(rgb[0], rgb[1], rgb[2]);
    list.push({ hex, L: luminance(hex), sat: mx > 8 ? (mx - mn) / mx : 0, n: v.n });
  });
  if (!list.length) return fallbackPalette('cover');

  list.sort((a, b) => b.n - a.n);
  const dominant = list[0].hex;

  const colourful = list.filter((x) => x.sat > 0.35 && x.L > 0.1 && x.L < 0.92);
  const pool = colourful.length ? colourful : list.slice();
  pool.sort((a, b) => {
    const sa = (a.sat * 1.4 + a.L * 0.25) * Math.sqrt(a.n);
    const sb = (b.sat * 1.4 + b.L * 0.25) * Math.sqrt(b.n);
    return sb - sa;
  });

  let vivid = boostSat(pool[0].hex, 1.42);
  for (let i = 0; i < 18 && contrast(vivid, INK_GROUND) < 4.2; i++) {
    vivid = mix(vivid, '#ffffff', 0.06);
  }

  const vividHue = hueOf(vivid);
  const alt =
    vividHue == null
      ? []
      : list
          .filter((x) => {
            if (x.hex === pool[0].hex || x.n < 10) return false;
            const h = hueOf(x.hex);
            if (h == null || x.L < 0.14) return false;
            const dh = Math.abs(h - vividHue);
            return Math.min(dh, 360 - dh) > 34;
          })
          .sort((a, b) => b.sat - a.sat || b.n - a.n);

  let second = alt.length ? alt[0].hex : mix(vivid, '#ffffff', 0.38);
  second = boostSat(second, 1.25);
  for (let i = 0; i < 14 && contrast(second, INK_GROUND) < 2.6; i++) {
    second = mix(second, '#ffffff', 0.09);
  }

  const dark = list.slice().sort((a, b) => a.L - b.L)[0].hex;
  return { dominant, vivid, second, dark };
}

/** Write a palette into the document's tint custom properties. */
export function applyPalette(pal: Palette): void {
  const root = document.documentElement;
  const ink = onTint(pal.vivid);
  root.style.setProperty('--tint-1', pal.vivid);
  root.style.setProperty('--tint-2', pal.second);
  root.style.setProperty('--tint-ink', tintInk(pal.vivid));
  root.style.setProperty('--on-tint', ink);
  root.style.setProperty('--on-tint-soft', onTintSoft(pal.vivid, ink));
  root.style.setProperty('--tint-1-soft', mix('#141418', pal.vivid, 0.16));
  root.style.setProperty('--tint-2-deep', mix(pal.dark, '#000000', 0.35));
  root.style.setProperty('--tint-2-now', mix(pal.dark, '#000000', 0.5));
  root.style.setProperty('--tint-2-panel', mix(pal.dark, '#000000', 0.65));
}
