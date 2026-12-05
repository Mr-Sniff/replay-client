/** Shared audio levels for the dot backgrounds, and the single place that arms the native tap. */

import { ReplayPlayer, type AudioLevels } from '../native/player';

const ZERO: AudioLevels = { rms: 0, peak: 0, bands: [0, 0, 0, 0, 0, 0, 0, 0], beat: false, vocal: 0 };

class LevelsStore {
  levels = $state<AudioLevels>(ZERO);
  enabled = $state(false);

  private requests = 0;
  private listening = false;
  private tick = 0;

  init(): void {
    if (this.listening) return;
    this.listening = true;
    ReplayPlayer.addListener('levels', (levels) => {
      this.levels = levels;
    }).catch(() => undefined);
    document.addEventListener('visibilitychange', () => this.sync());
  }

  /** A visible canvas wants levels. */
  request(): void {
    this.requests += 1;
    this.sync();
  }

  /** That canvas no longer needs levels. */
  release(): void {
    this.requests = Math.max(0, this.requests - 1);
    this.sync();
  }

  private sync(): void {
    this.tick += 1;
    const want = this.requests > 0 && document.visibilityState !== 'hidden';
    if (want === this.enabled) return;
    this.enabled = want;
    void ReplayPlayer.setVisualizer({ enabled: want }).catch(() => {
      // The web fallback synthesises levels; a failed bridge should not break the UI.
    });
    if (!want) this.levels = ZERO;
  }
}

export const levels = new LevelsStore();
