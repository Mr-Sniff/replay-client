/** Desktop volume control shared by the player bar and the Now-playing controls. */

import { settings } from './stores/settings.svelte';

/** Current volume as a whole percentage, for the range inputs. */
export function volumePercent(): number {
  return Math.round((settings.s.volume ?? 1) * 100);
}

/** Persist the volume from a 0..100 range value; keeps the player config in sync. */
export function setVolumePercent(percent: number): void {
  const value = percent / 100;
  if (!Number.isFinite(value)) return;
  void settings.patch({ volume: Math.max(0, Math.min(1, value)) });
}
