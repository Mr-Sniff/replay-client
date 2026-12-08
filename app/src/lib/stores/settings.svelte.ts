/** User settings, persisted with @capacitor/preferences (kv + secret in the desktop shell). */

import { Preferences } from '@capacitor/preferences';
import type { NetworkState } from '../native/player';
import type { TranscodeFormat } from '../api/subsonic';
import type { DotFollow, DotMotion } from '../dots/DotMatrix';
import { desktopApi, isDesktop } from '../desktop';

const SETTINGS_KEY = 'rp.settings.v1';
/** Replay token: never localStorage in the desktop shell. Same name the player uses. */
const REPLAY_TOKEN_SECRET = 'replay.token';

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
  /** Full-screen lyrics look: word-by-word, one whole bold line, or a kinetic word cloud. */
  lyricsStyle: 'classic' | 'bold' | 'poster';
  /** Lyrics timing adjustment in ms, -300..300: positive shows words earlier (default 0). */
  lyricsOffsetMs: number;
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
  /** Poll for remote commands from the user's other devices (default on). */
  replayAllowRemoteControl: boolean;
  /** Desktop: close the window to the tray instead of quitting. */
  closeToTray: boolean;
  /** Desktop: bottom player bar (default) or a docked Now playing column on the right. */
  desktopLayout: 'bar' | 'docked';
  /** Desktop: port for the casting relay on the LAN, 0 = default 45000 (random if it is busy). */
  castRelayPort: number;
  /** Desktop: HTML audio volume, 0..1 (also applied on the web build). */
  volume: number;
  /** Dot background animation: follow the OS, always animate, or keep it still. */
  backgroundMotion: DotMotion;
  /** What sizes the dots: the estimated voice (default) or the whole song's loudness. */
  dotsFollow: DotFollow;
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
    lyricsStyle: 'classic',
    lyricsOffsetMs: 0,
    playbackSpeed: 1,
    crossfadeSeconds: 0,
    crossfadeSkipAlbums: true,
    sleepFinishSong: false,
    replayServer: '',
    replayToken: '',
    replaySendOutputNames: true,
    replaySendModel: true,
    replayAllowRemoteControl: true,
    closeToTray: false,
    desktopLayout: 'bar',
    castRelayPort: 0,
    volume: 1,
    // Linux desktops often report reduced motion; animate by default in the desktop app.
    backgroundMotion: isDesktop ? 'always' : 'system',
    dotsFollow: 'voice',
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
    if (isDesktop && desktopApi) {
      try {
        const saved = (await desktopApi.kvGet(SETTINGS_KEY)) as Partial<Settings> | null;
        if (saved) {
          // The token is not part of the kv document; it lives in the encrypted secret store.
          const rest: Partial<Settings> = { ...saved };
          delete rest.replayToken;
          this.s = { ...defaultSettings(), ...rest };
        }
        const token = await desktopApi.secretGet(REPLAY_TOKEN_SECRET);
        this.s = { ...this.s, replayToken: token ?? '' };
        // Let the main process follow the renderer's saved preference (it owns the window close).
        void desktopApi.setCloseToTray(this.s.closeToTray).catch(() => undefined);
      } catch {
        // keep defaults
      }
      this.ready = true;
      return;
    }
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
    if (isDesktop && desktopApi) {
      const rest: Settings = { ...this.s, replayToken: '' };
      try {
        await desktopApi.kvSet(SETTINGS_KEY, rest);
        if (partial.replayToken !== undefined) {
          await desktopApi.secretSet(REPLAY_TOKEN_SECRET, this.s.replayToken);
        }
      } catch {
        // best effort; the in-memory value still drives this session
      }
      return;
    }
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
