/** User settings, persisted with @capacitor/preferences. */

import { Preferences } from '@capacitor/preferences';
import type { NetworkState } from '../native/player';
import type { TranscodeFormat } from '../api/subsonic';

const SETTINGS_KEY = 'rp.settings.v1';

export interface Settings {
  replayGain: 'off' | 'track' | 'album';
  preampDb: number;
  wifiFormat: TranscodeFormat;
  mobileFormat: TranscodeFormat;
  scrobble: boolean;
  scrobblePercent: number;
  scrobbleMaxSeconds: number;
  wifiOnly: boolean;
  limitBytes: number;
  /** Unfollowing an auto-download source also deletes its downloaded files (default off). */
  deleteDownloadsOnUnfollow: boolean;
  deviceName: string;
  /** Full-screen lyrics on the current accent colour instead of off-white. */
  lyricsAccent: boolean;
  /** Playback rate 0.5–2.0, pitch preserved (default 1). */
  playbackSpeed: number;
  /** Crossfade length in seconds, 0 = off (gapless), up to 12. */
  crossfadeSeconds: number;
  /** Keep same-album consecutive tracks gapless even when crossfade is on. */
  crossfadeSkipAlbums: boolean;
  /** Default for the sleep timer's "Finish the current song" toggle. */
  sleepFinishSong: boolean;
  /** Replay server address, e.g. "http://host:30045" (no trailing slash). */
  replayServer: string;
  /** Device token from Replay's Admin tab. Never logged. */
  replayToken: string;
  /** Send hardware output names (Bluetooth/cast) with play records. */
  replaySendOutputNames: boolean;
  /** Send the device model with play records. */
  replaySendModel: boolean;
}

export function defaultSettings(): Settings {
  return {
    replayGain: 'off',
    preampDb: 0,
    wifiFormat: 'original',
    mobileFormat: 'opus-128',
    scrobble: true,
    scrobblePercent: 50,
    scrobbleMaxSeconds: 240,
    wifiOnly: true,
    limitBytes: 0,
    deleteDownloadsOnUnfollow: false,
    deviceName: 'my phone',
    lyricsAccent: false,
    playbackSpeed: 1,
    crossfadeSeconds: 0,
    crossfadeSkipAlbums: true,
    sleepFinishSong: false,
    replayServer: '',
    replayToken: '',
    replaySendOutputNames: true,
    replaySendModel: true,
  };
}

export const LIMIT_PRESETS: { value: number; label: string }[] = [
  { value: 0, label: 'No limit' },
  { value: 1 * 1024 ** 3, label: '1 GB' },
  { value: 2 * 1024 ** 3, label: '2 GB' },
  { value: 5 * 1024 ** 3, label: '5 GB' },
  { value: 10 * 1024 ** 3, label: '10 GB' },
  { value: 25 * 1024 ** 3, label: '25 GB' },
  { value: 50 * 1024 ** 3, label: '50 GB' },
];

class SettingsStore {
  ready = $state(false);
  s = $state<Settings>(defaultSettings());
  /** Bumped on every save so the app can push the config to the player. */
  rev = $state(0);

  async init(): Promise<void> {
    try {
      const { value } = await Preferences.get({ key: SETTINGS_KEY });
      if (value) {
        const saved = JSON.parse(value) as Partial<Settings>;
        this.s = { ...defaultSettings(), ...saved };
      }
    } catch {
      // keep defaults
    }
    this.ready = true;
  }

  async patch(partial: Partial<Settings>): Promise<void> {
    this.s = { ...this.s, ...partial };
    this.rev += 1;
    try {
      await Preferences.set({ key: SETTINGS_KEY, value: JSON.stringify(this.s) });
    } catch {
      // ignore
    }
  }

  formatFor(network: NetworkState): TranscodeFormat {
    return network.wifi ? this.s.wifiFormat : this.s.mobileFormat;
  }
}

export const settings = new SettingsStore();
