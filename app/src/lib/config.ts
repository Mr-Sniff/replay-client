/** Push the stored account + settings to the native player. */

import { ReplayPlayer } from './native/player';
import { auth } from './stores/auth.svelte';
import { settings } from './stores/settings.svelte';

export async function applyPlayerConfig(): Promise<void> {
  const session = auth.session;
  if (!session) return;
  const s = settings.s;
  await ReplayPlayer.configure({
    server: session.server,
    user: session.user,
    token: session.token,
    salt: session.salt,
    client: 'replay-player',
    deviceName: s.deviceName || undefined,
    scrobble: s.scrobble,
    scrobblePercent: s.scrobblePercent,
    scrobbleMaxSeconds: s.scrobbleMaxSeconds,
    replayGain: s.replayGain,
    replayGainPreampDb: s.preampDb,
    playbackSpeed: s.playbackSpeed,
    crossfadeSeconds: s.crossfadeSeconds,
    crossfadeSkipAlbums: s.crossfadeSkipAlbums,
  });
  await ReplayPlayer.setDownloadSettings({
    wifiOnly: s.wifiOnly,
    limitBytes: s.limitBytes,
  });
}
