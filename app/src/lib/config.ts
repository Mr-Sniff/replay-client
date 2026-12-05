/** Push the stored account + settings to the native player. */

import { ReplayPlayer } from './native/player';
import { auth } from './stores/auth.svelte';
import { settings } from './stores/settings.svelte';
import { isDesktop } from './desktop';

/** Last Replay upload config pushed to the player; only a real change triggers a sync. */
let pushedReplayConfig = '';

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
    ...(isDesktop ? { volume: s.volume, castRelayPort: s.castRelayPort } : {}),
    crossfadeSeconds: s.crossfadeSeconds,
    crossfadeSkipAlbums: s.crossfadeSkipAlbums,
  });
  await ReplayPlayer.setDownloadSettings({
    wifiOnly: s.wifiOnly,
    limitBytes: s.limitBytes,
  });
  const replayKey = [s.replayServer, s.replayToken, s.replaySendOutputNames, s.replaySendModel, s.replayAllowRemoteControl].join('\n');
  if (replayKey !== pushedReplayConfig) {
    pushedReplayConfig = replayKey;
    await ReplayPlayer.setReplayConfig({
      server: s.replayServer,
      token: s.replayToken,
      sendOutputNames: s.replaySendOutputNames,
      sendModel: s.replaySendModel,
      allowRemoteControl: s.replayAllowRemoteControl,
    });
  }
}
