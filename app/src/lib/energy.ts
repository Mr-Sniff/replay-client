/**
 * Tiny WebView-side energy meter.
 *
 * The DotMatrix canvas and the full-screen lyrics overlay render in the WebView, so their cost
 * shows up as app CPU on Android's battery page without any hint of where it came from. Counting
 * here is just a few integer increments per frame/update; every 60 s the deltas are handed to the
 * native EnergyStats so they land in the same day buckets as the native audio, visualizer and
 * download counters. In the browser (player-web.ts) the deltas stay in memory.
 */

import { ReplayPlayer } from './native/player';

const REPORT_MS = 60_000;
/** A gap longer than this is a pause, not visible time. */
const MAX_FRAME_GAP_MS = 250;
const MAX_LYRICS_GAP_MS = 200;

class EnergyMeter {
  private dotFrames = 0;
  private dotAnimMs = 0;
  private dotSettledMs = 0;
  private lyricsTicks = 0;
  private lyricsMs = 0;
  private lastDotAt = 0;
  private lastLyricsAt = 0;
  private reporting = false;

  constructor() {
    if (typeof window !== 'undefined') {
      window.setInterval(() => this.report(), REPORT_MS);
    }
  }

  /** One DotMatrix canvas frame. `settled` is the paused/idle ~10 fps state. */
  dotFrame(settled: boolean): void {
    const now = performance.now();
    const gap = this.lastDotAt ? now - this.lastDotAt : 0;
    this.lastDotAt = now;
    const delta = gap > 0 && gap <= MAX_FRAME_GAP_MS ? gap : 0;
    this.dotFrames += 1;
    if (settled) this.dotSettledMs += delta;
    else this.dotAnimMs += delta;
  }

  lyricsOpen(): void {
    this.lastLyricsAt = performance.now();
  }

  /** One full-screen lyrics update (the component ticks at 20 Hz). */
  lyricsTick(): void {
    const now = performance.now();
    if (this.lastLyricsAt) {
      const gap = now - this.lastLyricsAt;
      this.lyricsMs += gap > 0 && gap <= MAX_LYRICS_GAP_MS ? gap : 0;
    }
    this.lastLyricsAt = now;
    this.lyricsTicks += 1;
  }

  lyricsClosed(): void {
    this.lyricsTick();
    this.lastLyricsAt = 0;
  }

  private report(): void {
    if (this.reporting) return;
    const pending = {
      dotFrames: this.dotFrames,
      dotAnimMs: this.dotAnimMs,
      dotSettledMs: this.dotSettledMs,
      lyricsMs: this.lyricsMs,
      lyricsTicks: this.lyricsTicks,
    };
    if (
      pending.dotFrames === 0 &&
      pending.dotAnimMs === 0 &&
      pending.dotSettledMs === 0 &&
      pending.lyricsMs === 0 &&
      pending.lyricsTicks === 0
    ) {
      return;
    }
    this.dotFrames = 0;
    this.dotAnimMs = 0;
    this.dotSettledMs = 0;
    this.lyricsMs = 0;
    this.lyricsTicks = 0;
    this.reporting = true;
    void ReplayPlayer.reportEnergy(pending)
      .catch(() => {
        // Keep the deltas for the next report; a missing bridge must not lose a minute.
        this.dotFrames += pending.dotFrames;
        this.dotAnimMs += pending.dotAnimMs;
        this.dotSettledMs += pending.dotSettledMs;
        this.lyricsMs += pending.lyricsMs;
        this.lyricsTicks += pending.lyricsTicks;
      })
      .finally(() => {
        this.reporting = false;
      });
  }
}

export const energy = new EnergyMeter();
