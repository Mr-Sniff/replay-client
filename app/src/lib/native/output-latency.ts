/** Desktop/web: how long audio takes from the player's reported position to the speakers. */

let latencyMs = 0;

export function setOutputLatencyMs(ms: number): void {
  latencyMs = Number.isFinite(ms) ? Math.max(0, Math.min(500, ms)) : 0;
}

export function outputLatencyMs(): number {
  return latencyMs;
}
