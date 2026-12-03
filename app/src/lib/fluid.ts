/** The shared Replay fluid background and its per-section accents. */

import type { FluidInstance } from '../vite-env';
import { ReplayPlayer } from './native/player';

let fluid: FluidInstance | null = null;
let section = 'overview';
const colorsByUrl = new Map<string, string[]>();
let coverToken = 0;

const TAB_ACCENT: Record<string, string> = {
  home: 'overview',
  library: 'artists',
  search: 'tracks',
  replay: 'replay',
  settings: 'lab',
  log: 'replay',
};

function clamp01(v: number): number {
  return Math.max(0, Math.min(1, v));
}

export function initFluid(canvas: HTMLCanvasElement | null): void {
  if (!canvas || fluid || !window.Fluid) return;
  fluid = new window.Fluid(canvas, { scale: 0.35, blur: 14, grain: 0.35 });
  applySection(section);
}

export function applySection(key: string): void {
  section = key;
  try {
    window.ReplayTheme.apply(key);
    fluid?.setScene(window.ReplayTheme.cover(key), 1.5);
  } catch {
    // theme scripts missing: the CSS fallback accent stays
  }
}

export function applyTab(tab: string): void {
  applySection(TAB_ACCENT[tab] ?? 'overview');
  fluid?.pulse(0.6);
}

/** Paint the CSS accent variables for an arbitrary accent colour. */
function applyAccent(accent: string): void {
  try {
    const F = window.Fluid;
    const [h, s] = F.toHsl(accent);
    const style = document.documentElement.style;
    style.setProperty('--accent', accent);
    style.setProperty('--accent-soft', F.fromHsl(h, s, 0.78));
    style.setProperty('--accent-ink', F.fromHsl(h, Math.min(1, s), 0.12));
    style.setProperty('--accent-dim', `${accent}33`);
    style.setProperty('--accent-glow', window.ReplayTheme.glow(accent));
  } catch {
    // ignore
  }
}

function paintCover(colors: string[]): void {
  try {
    const clean = window.Fluid.cleanColors(colors);
    applyAccent(clean[0]);
    fluid?.setScene(window.ReplayTheme.detail(colors), 1.6);
  } catch {
    // ignore
  }
}

/**
 * Scene follows a cover: sampled colours from the native side, cleaned by Fluid, with the text
 * accent set to the same colour. Falls back to the section scene when there are no colours.
 */
export async function setCoverScene(url: string | undefined, fallbackKey = 'albums'): Promise<void> {
  const token = ++coverToken;
  if (!url) {
    applySection(fallbackKey);
    return;
  }
  const hit = colorsByUrl.get(url);
  if (hit && hit.length) {
    paintCover(hit);
    return;
  }
  try {
    const { colors } = await ReplayPlayer.getImageColors({ url });
    if (token !== coverToken) return;
    if (!colors || colors.length === 0) {
      applySection(fallbackKey);
      return;
    }
    colorsByUrl.set(url, colors);
    paintCover(colors);
  } catch {
    if (token === coverToken) applySection(fallbackKey);
  }
}

export function applyCoverUrl(url: string | undefined, fallbackKey = 'albums'): void {
  void setCoverScene(url, fallbackKey);
}

export function setFluidScroll(y: number): void {
  fluid?.setScroll(clamp01(y / 1400));
}

export function pulseFluid(amount = 0.5): void {
  fluid?.pulse(amount);
}
