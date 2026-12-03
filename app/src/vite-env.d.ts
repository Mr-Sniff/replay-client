/// <reference types="svelte" />
/// <reference types="vite/client" />

/* ---------- shared Replay scripts (public/shared/fluid.js, theme.js) ---------- */

export interface FluidScene {
  palette: string[];
  sources: [number, number][];
  weights: number[];
  freq: number;
  speed: number;
  warp: number;
  shape: number;
  squash: number;
  glow: number;
  reach: number;
  aura: number;
}

export interface FluidInstance {
  canvas: HTMLCanvasElement;
  scale: number;
  setScene(scene: Partial<FluidScene>, duration?: number): void;
  setScroll(value: number): void;
  setFade(value: number): void;
  pulse(value?: number): void;
}

export interface FluidApi {
  new (
    canvas: HTMLCanvasElement,
    opts?: { scale?: number; blur?: number; grain?: number; scene?: Partial<FluidScene> },
  ): FluidInstance;
  sceneFromAccent(accent: string, overrides?: Partial<FluidScene>): FluidScene;
  cleanColors(colors: string[], fallback?: string): string[];
  toHsl(hex: string): [number, number, number];
  fromHsl(h: number, s: number, l: number): string;
  scenes: Record<string, FluidScene>;
}

export interface ReplayThemeApi {
  sections: Record<string, { label: string; accent: string }>;
  cover(key: string): FluidScene;
  detail(colors: string[], index?: number): FluidScene;
  glow(accent: string): string;
  apply(key: string): void;
}

declare global {
  interface Window {
    Fluid: FluidApi;
    ReplayTheme: ReplayThemeApi;
    Capacitor?: { getPlatform?: () => string };
  }
}
