/** How far ahead of the player's reported position word-synced lyrics run. */

import { outputLatencyMs } from './native/output-latency';
import { settings } from './stores/settings.svelte';

/**
 * A word lit exactly as it is sung already reads as late, and the display ticks every 50 ms,
 * so words show a little early by default.
 */
export const LYRICS_LEAD_MS = 150;

/** Lead plus the measured audio output delay (desktop) plus the user's own adjustment. */
export function lyricsLeadMs(): number {
  return LYRICS_LEAD_MS + outputLatencyMs() + (settings.s.lyricsOffsetMs ?? 0);
}
