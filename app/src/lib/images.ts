/**
 * Cover loading that is safe for canvas work.
 *
 * Navidrome covers are cross-origin but Navidrome allows CORS, so they load as CORS images and can be
 * drawn into a canvas without tainting it (blob fetch as a fallback). Images are
 * cached per URL; the cache is bounded so long listening sessions cannot grow forever.
 */

import { viewUrl } from './api/art';
import { applyPalette, extractPalette, fallbackPalette, type Palette } from './color';

export interface LoadedCover {
  img: HTMLImageElement;
  url: string;
}

const MAX_IMAGES = 180;
const images = new Map<string, Promise<LoadedCover | null>>();
const palettes = new Map<string, Palette>();

function remember<T>(map: Map<string, T>, key: string, value: T, max: number): void {
  if (!map.has(key) && map.size >= max) {
    const first = map.keys().next().value;
    if (first !== undefined) map.delete(first);
  }
  map.set(key, value);
}

async function decodeImage(src: string, crossOrigin?: 'anonymous'): Promise<HTMLImageElement> {
  const img = new Image();
  img.decoding = 'async';
  if (crossOrigin) img.crossOrigin = crossOrigin;
  img.src = src;
  if (typeof img.decode === 'function') await img.decode();
  else
    await new Promise<void>((resolve, reject) => {
      img.onload = () => resolve();
      img.onerror = () => reject(new Error('cover decode'));
    });
  return img;
}

/** Fetch + decode a cover once. Returns null when the image cannot be read at all. */
export function loadCover(rawUrl: string): Promise<LoadedCover | null> {
  if (!rawUrl) return Promise.resolve(null);
  const url = viewUrl(rawUrl);
  const hit = images.get(url);
  if (hit) return hit;

  const promise = (async (): Promise<LoadedCover | null> => {
    // 1) Navidrome sends `Access-Control-Allow-Origin: *`, so a CORS image is canvas-safe and avoids
    //    the native HTTP bridge (which is unreliable with binary bodies).
    try {
      return { img: await decodeImage(url, 'anonymous'), url };
    } catch {
      /* server without CORS headers: try the blob route */
    }
    // 2) Fetch as a blob and decode an object URL (still canvas-safe).
    try {
      const res = await fetch(url, { method: 'GET' });
      if (!res.ok) throw new Error(`cover ${res.status}`);
      const blob = await res.blob();
      if (!blob.type.startsWith('image/')) throw new Error('not an image');
      const objectUrl = URL.createObjectURL(blob);
      return { img: await decodeImage(objectUrl), url: objectUrl };
    } catch {
      /* fall through */
    }
    // 3) Plain image. Drawing it may taint the canvas, which callers handle.
    try {
      return { img: await decodeImage(url), url };
    } catch {
      return null;
    }
  })();

  remember(images, url, promise, MAX_IMAGES);
  return promise;
}

export function paletteFor(url: string, seed = 'cover'): Promise<Palette> {
  if (!url) return Promise.resolve(fallbackPalette(seed));
  const hit = palettes.get(url);
  if (hit) return Promise.resolve(hit);
  return loadCover(url).then((cover) => {
    const pal = cover ? extractPalette(cover.img) : fallbackPalette(seed || url);
    remember(palettes, url, pal, MAX_IMAGES);
    return pal;
  });
}

let tintToken = 0;

/**
 * Apply the cover's palette to the whole interface. Older requests lose the race silently; with no
 * URL the deterministic fallback is used immediately.
 */
export function applyTintFromCover(url: string | undefined, seed = 'replay'): void {
  const token = ++tintToken;
  if (!url) {
    applyPalette(fallbackPalette(seed));
    return;
  }
  void paletteFor(url, seed).then((pal) => {
    if (token === tintToken) applyPalette(pal);
  });
}

/** A cover stretched over a rectangle, downscaled for dot sampling. */
export function drawCoverRect(
  img: CanvasImageSource,
  width: number,
  height: number,
): HTMLCanvasElement | null {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(width));
  c.height = Math.max(1, Math.round(height));
  const g = c.getContext('2d', { willReadFrequently: true });
  if (!g) return null;
  const iw = (img as HTMLImageElement).naturalWidth || (img as HTMLImageElement).width || 1;
  const ih = (img as HTMLImageElement).naturalHeight || (img as HTMLImageElement).height || 1;
  const scale = Math.max(c.width / iw, c.height / ih);
  const dw = iw * scale;
  const dh = ih * scale;
  g.imageSmoothingQuality = 'high';
  try {
    g.drawImage(img, (c.width - dw) / 2, (c.height - dh) / 2, dw, dh);
  } catch {
    return null;
  }
  return c;
}
