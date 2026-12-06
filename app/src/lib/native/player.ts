/*
 * Bridge contract between the Svelte interface and the native player.
 *
 * Android: Kotlin Capacitor plugin "ReplayPlayer" (android/app/src/main/java/dev/replay/player/),
 *          Media3 ExoPlayer in a MediaSessionService. The native side owns the queue, playback,
 *          tracking, scrobbling and downloads, so everything keeps working with the screen off
 *          (the WebView is throttled in the background and must not be relied on).
 * Browser (npm run dev): web fallback in ./player-web.ts using an <audio> element, same API.
 *
 * Keep this file the single source of truth. Change it first, then both implementations.
 */
import { registerPlugin, type PluginListenerHandle } from '@capacitor/core';
import { diagLog } from '../diag';

/* ---------- tracking (format = ../../../../../replay-tracker/EVENTS.md) ---------- */

export type ReasonStart = 'trackdone' | 'fwdbtn' | 'backbtn' | 'clickrow' | 'appload' | 'remote' | 'unknown';
export type ReasonEnd = 'trackdone' | 'fwdbtn' | 'backbtn' | 'endplay' | 'pause-timeout' | 'appclose' | 'sleeptimer' | 'unknown';

/** What started a queue (EVENTS.md v2 `context`). */
export type PlayContextType =
  | 'album'
  | 'playlist'
  | 'artist'
  | 'search'
  | 'queue'
  | 'radio'
  | 'library'
  | 'home'
  | 'unknown';

export interface PlayContext {
  type: PlayContextType;
  id?: string;
  name?: string;
}

export interface DeviceInfo {
  id: string;
  kind: 'phone' | 'tablet' | 'desktop' | 'laptop' | 'car' | 'tv' | 'watch' | 'other';
  model?: string;
  os?: string;
  appVersion?: string;
}

export interface PlayOutput {
  type: 'speaker' | 'wired' | 'bluetooth' | 'usb' | 'cast' | 'car' | 'other';
  name?: string;
}

/** One credited artist, from OpenSubsonic `artists` when the server lists them. */
export interface TrackArtist {
  id?: string;
  name: string;
}

/** One play, the EVENTS.md v2 record plus local-only fields prefixed with "local". */
export interface PlayEvent {
  v?: 1 | 2;                  // 2 when the v2 fields are present; missing means 1
  id: string;                 // ULID made on the device
  device: string;             // from configure().deviceName, default Build.MODEL
  source: 'player-android' | 'player-desktop' | 'player-web';
  player: string;             // "Replay Player"
  start: string;              // ISO UTC, when this song started playing
  end: string | null;         // ISO UTC, null while still in progress
  msPlayed: number;           // time actually playing, pauses excluded
  reasonStart: ReasonStart;
  reasonEnd: ReasonEnd | null; // null while in progress
  seeks: number;
  offline: boolean;           // no validated network connection when the play started or ended
  shuffle: boolean;
  deviceInfo?: DeviceInfo;
  tzOffsetMin?: number;
  startPositionMs?: number;
  endPositionMs?: number;
  seekMs?: { fwd: number; back: number };
  context?: PlayContext;
  queuePosition?: number;
  repeat?: 'off' | 'all' | 'one';
  network?: 'wifi' | 'cellular' | 'ethernet' | 'none';
  output?: PlayOutput;
  stallMs?: number;
  format?: { codec?: string; bitrateKbps?: number; transcoded?: boolean };
  foregroundMs?: number;
  screenOffMs?: number;
  lyricsMs?: number;
  speed?: number;
  crossfadeMs?: number;
  starred?: boolean;          // starred (true) or unstarred (false) during this play
  rating?: number;            // rating set during this play
  track: {
    title: string;
    artist: string;
    album: string;
    durationMs: number;
    navidromeId: string;
    albumId?: string;
    artistId?: string;
    artists?: TrackArtist[];
    trackNumber?: number;
  };
  /* local-only, not sent to Replay */
  localFromDownload: boolean; // played from a downloaded file
  localScrobbled: boolean;    // Navidrome scrobble (submission=true) was accepted
  localSynced: boolean;       // uploaded to Replay as accepted/duplicate
  localUploadError?: string;  // Replay rejected the record; only retried from Diagnostics
  localDeleted?: boolean;     // desktop shell: tombstone for records removed in the UI
}

/** Status of the Replay upload queue (Settings and Diagnostics). */
export interface SyncStatus {
  lastSyncAt: string | null;  // ISO UTC of the last successful upload
  waiting: number;            // closed records not uploaded yet
  rejected: number;           // records Replay refused, waiting for "Retry rejected"
  lastError: string | null;   // last upload/health error, null after a successful sync
}

/* ---------- app updates (Android self-update through the Replay server) ---------- */

export interface AppVersion {
  versionCode: number;
  versionName: string;
}

export interface AppUpdateInfo {
  versionCode: number;
  versionName: string;
  size?: number;              // APK bytes
  notes?: string;             // optional release note from the build script
}

export interface AppUpdateCheck {
  available: boolean;
  current: AppVersion;        // installed version (Android: PackageManager)
  latest?: AppUpdateInfo;     // present when available
  reason?: 'no-server' | 'unpublished' | 'web' | 'invalid' | string;
}

export type AppUpdateState =
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'installing'
  | 'needsPermission'
  | 'error';

/** Progress of downloadUpdate(), from the 'update' event stream. */
export interface AppUpdateProgress {
  state: AppUpdateState;
  progress?: number;          // 0..1
  bytes?: number;
  total?: number;
  error?: string;
}

/* ---------- queue and playback ---------- */

export interface TrackItem {
  id: string;                 // Navidrome song id
  title: string;
  artist: string;
  album: string;
  albumId?: string;
  artistId?: string;
  artists?: TrackArtist[];    // every credited artist, when the server lists them
  trackNumber?: number;       // position on the album (EVENTS.md v2)
  durationMs: number;
  coverUrl?: string;          // full getCoverArt URL incl. auth (used for notification artwork)
  streamUrl: string;          // full stream.view URL incl. auth and transcoding params
  downloadUrl?: string;       // full download.view URL (original file), used by download()
  suffix?: string;            // original file extension, e.g. "flac"
  bitrateKbps?: number;       // original bit rate, or the requested transcode bit rate
  transcoded?: boolean;       // this stream URL asks Navidrome for a transcode
  originalSuffix?: string;    // the file's own format when transcoded
  originalBitrateKbps?: number;
  sampleRate?: number;        // Hz, OpenSubsonic samplingRate
  bitDepth?: number;          // OpenSubsonic bitDepth
  replayGainTrack?: number;   // dB, from OpenSubsonic replayGain.trackGain
  replayGainAlbum?: number;   // dB, from OpenSubsonic replayGain.albumGain
  starred?: boolean;
  /** What started the queue; stamped on every item by setQueue/addNext/addToQueue. */
  context?: PlayContext;
}

export type RepeatMode = 'off' | 'all' | 'one';

/** Sleep timer state. Not persisted across process death. */
export interface SleepState {
  /** Wall-clock epoch ms when playback stops, or null when off / already waiting for the song. */
  endsAtMs: number | null;
  /** Let the current song finish before stopping instead of pausing the moment the timer ends. */
  finishSong: boolean;
  /** The timer expired mid-song and is waiting for the end of the current item. */
  waitingForSongEnd: boolean;
}

/* ---------- casting (Android: Chromecast + DLNA) ---------- */

export interface CastDevice {
  id: string;
  name: string;
  type: 'chromecast' | 'dlna';
  model?: string;
}

/** Desktop (Linux): the firewall is blocking the cast relay port. */
export interface CastFirewallNotice {
  tool: 'ufw' | 'firewalld';
  port: number;
  /** Network CIDR of the relay interface, e.g. "192.168.3.0/24". */
  subnet: string;
  deviceId?: string;
  deviceName?: string;
}

/** Active cast target. The phone relays the audio so the renderer never reaches Navidrome. */
export interface CastState {
  active: boolean;
  deviceName: string;
  type: 'chromecast' | 'dlna';
  /** 0..100 device volume while casting. */
  volume?: number;
}

export interface PlayerState {
  playing: boolean;
  buffering: boolean;
  index: number;              // index of current item in the queue (play order), -1 if empty
  current: TrackItem | null;
  positionMs: number;
  durationMs: number;
  shuffle: boolean;
  repeat: RepeatMode;
  fromDownload: boolean;      // current item plays from a local file
  speed: number;              // playback rate, pitch preserved (0.5–2.0)
  sleep: SleepState;
  cast: CastState | null;     // active Chromecast/DLNA target
  castAvailable?: boolean;    // false when Google Play Services / Cast is unavailable
  error?: string;             // last playback error, cleared on next successful play
}

export interface QueueState {
  items: TrackItem[];         // in play order (shuffle applied)
  index: number;
}

/* ---------- handoff / remote control between the user's own devices ---------- */

/** A track as published in a session; TrackItem fields needed to play it may also be present. */
export interface SessionTrack {
  id: string;
  title: string;
  artist: string;
  album: string;
  albumId?: string;
  artistId?: string;
  artists?: TrackArtist[];
  trackNumber?: number;
  durationMs: number;
  coverArt?: string;
  coverUrl?: string;
  streamUrl?: string;
  downloadUrl?: string;
  suffix?: string;
  bitrateKbps?: number;
  transcoded?: boolean;
  replayGainTrack?: number;
  replayGainAlbum?: number;
  starred?: boolean;
  context?: PlayContext;
}

/** Another device's published playback session (GET /api/sessions). */
export interface RemoteSession {
  deviceId: string;
  deviceName: string;
  kind: DeviceInfo['kind'] | string;
  updatedAt: string;          // ISO UTC, server time of the last publish
  playing: boolean;
  current: SessionTrack | null;
  positionMs: number;         // estimated live position when the server answered
  positionAt: number;         // epoch ms of that estimate
  queue: SessionTrack[];
  index: number;
  shuffle: boolean;
  repeat: RepeatMode;
  speed: number;
  context?: PlayContext;
  stale?: boolean;            // last publish was more than 2 minutes ago
}

export type RemoteCommand =
  | { type: 'play' | 'pause' | 'toggle' | 'next' | 'previous' }
  | { type: 'seek'; positionMs: number }
  | { type: 'takeover'; byDeviceId?: string; byDeviceName?: string };

/** One word-sync generation request on Replay (GET /api/lyrics/requests). */
/** Settings → Word sync: newer servers also group the requests and list every finished song. */
export interface WordSyncOverview {
  requests: WordSyncRequest[];
  processing?: WordSyncRequest[];
  /** Oldest first: the order the worker takes them. */
  queued?: WordSyncRequest[];
  failed?: WordSyncRequest[];
  /** Every word-synced song, alphabetical. */
  done?: { songId: string; title: string; artist: string; lang?: string | null; source?: string | null; generatedAt?: string | null }[];
}

export interface WordSyncRequest {
  songId: string;
  title: string;
  artist: string;
  album?: string;
  status: 'queued' | 'processing' | 'done' | 'failed';
  stage?: string | null;
  error?: string | null;
  requestedAt?: string;
  updatedAt?: string;
  requestedBy?: string;
  /** Server-side merge: word-synced lyrics already exist for this song. */
  done?: boolean;
}

export interface PlayerConfig {
  server: string;             // e.g. "https://music.example.com" (no trailing slash)
  user: string;
  token: string;              // md5(password + salt)
  salt: string;
  client: string;             // "replay-player"
  deviceName?: string;
  scrobble: boolean;          // send Navidrome scrobbles
  scrobblePercent: number;    // scrobble once msPlayed >= this % of duration (default 50) ...
  scrobbleMaxSeconds: number; // ... or this many seconds (default 240), whichever comes first; min 30 s
  replayGain: 'off' | 'track' | 'album';
  replayGainPreampDb: number; // default 0
  playbackSpeed: number;      // 0.5–2.0, pitch preserved (default 1)
  volume?: number;            // desktop shell: HTML audio volume 0..1 (default 1)
  castRelayPort?: number;     // desktop shell: cast relay port, 0 = default 45000 (random if busy)
  crossfadeSeconds: number;   // 0 = off/gapless, up to 12
  crossfadeSkipAlbums: boolean; // don't crossfade between consecutive tracks of one album
}

/* ---------- downloads ---------- */

export type DownloadStatus = 'queued' | 'downloading' | 'done' | 'failed';

export interface DownloadedTrack {
  id: string;
  status: DownloadStatus;
  bytes: number;
  totalBytes: number;         // 0 if unknown
  error?: string;
  item: TrackItem;            // metadata saved at download time (for offline browsing)
  coverPath?: string;         // local file path of the cover, use Capacitor.convertFileSrc()
  groups: DownloadGroup[];    // albums/playlists this track was downloaded as part of
  addedAt: string;            // ISO
}

export interface DownloadGroup {
  type: 'album' | 'playlist' | 'track';
  id: string;
  name: string;
}

export interface DownloadSettings {
  wifiOnly: boolean;          // default true
  limitBytes: number;         // 0 = no limit; new downloads fail with "storage limit" when full
}

/**
 * Live loudness of what is playing, for the audio-reactive dot backgrounds. Computed natively from
 * the decoded PCM (Media3 TeeAudioProcessor, no microphone permission), delayed to line up with
 * what you hear. All values 0..1.
 */
export interface AudioLevels {
  rms: number;                // overall loudness, smoothed (~80 ms)
  peak: number;               // fast peak follower
  bands: number[];            // 8 log-spaced frequency bands, low → high, each normalised 0..1
  beat: boolean;              // true on the frame a bass onset is detected
  vocal?: number;             // mid-minus-side singing-range amplitude, smoothed (~0..1)
}

export interface NetworkState {
  online: boolean;            // validated internet connection
  wifi: boolean;              // unmetered (wifi/ethernet)
}

/* ---------- battery / energy breakdown ---------- */

export type EnergyContextId = 'fg' | 'bg-on' | 'bg-off';

export interface EnergyContextStats {
  context: EnergyContextId;   // fg, background with screen on, background with screen off
  playing: boolean;           // split by playback inside each context
  wallMs: number;
  cpuMs: number;
  batteryDrop: number;        // percentage points lost while discharging in this context
}

/** One day (or the current session) of the app's own energy counters. */
export interface EnergyStats {
  date: string;               // local YYYY-MM-DD, '' for the session record
  sinceMs: number;            // local midnight (or process start for the session), epoch ms
  wallMs: number;
  cpuMs: number;              // Process.getElapsedCpuTime() attributed to the contexts
  playbackMs: number;
  playbackStreamMs: number;   // playing while streaming
  playbackLocalMs: number;    // playing a downloaded file
  contexts: EnergyContextStats[]; // 6 entries: fg/bg-on/bg-off × idle/playing
  batteryDrop: number;        // percentage points, only while discharging
  batteryLevel: number;       // 0..100, -1 if unknown
  charging: boolean;
  chargingMs: number;
  wakeMediaMs: number;        // playing time = Media3 WAKE_MODE_NETWORK wake lock
  wakeDownloadMs: number;     // DownloadService partial wake + Wi-Fi lock
  downloadBytes: number;      // bytes written by Downloads
  downloadServiceMs: number;  // DownloadService alive time
  otherBytes: number;         // TrafficStats bytes not accounted for by downloads
  vizFgMs: number;            // PCM visualizer analysis time
  vizBgMs: number;            // should be ~0; background analysis is a bug
  vizFrames: number;          // analysis windows (FFT frames) computed
  vizFgFrames: number;        // of those, while foreground
  vizBgFrames: number;        // of those, in the background (should be 0)
  dotFrames: number;          // dot-matrix canvas frames drawn (WebView)
  dotAnimMs: number;          // dot-matrix visible time while animating
  dotSettledMs: number;       // dot-matrix visible time while settled (~10 fps)
  lyricsMs: number;           // full-screen lyrics overlay open time
  lyricsTicks: number;        // lyrics overlay update ticks
}

export interface EnergyReport {
  today: EnergyStats;
  days: EnergyStats[];        // last 7 local days, oldest first, including today
  session: EnergyStats;       // since this process started
  sinceMs: number;            // today's local midnight
}

export interface EnergyJsDelta {
  dotFrames: number;
  dotAnimMs: number;
  dotSettledMs: number;
  lyricsMs: number;
  lyricsTicks: number;
}

/* ---------- plugin ---------- */

export interface ReplayPlayerPlugin {
  configure(config: PlayerConfig): Promise<void>;

  /** Replace the queue and start playing items[startIndex]. reason is recorded as reasonStart. */
  setQueue(opts: { items: TrackItem[]; startIndex: number; startPositionMs?: number; shuffle?: boolean; reason?: ReasonStart; context?: PlayContext }): Promise<void>;
  play(): Promise<void>;
  pause(): Promise<void>;
  toggle(): Promise<void>;
  next(): Promise<void>;                          // reasonEnd/reasonStart = fwdbtn
  // Restarts the song if position > 3 s, else the previous item (backbtn). force: always the
  // previous item (mini-bar swipe).
  previous(opts?: { force?: boolean }): Promise<void>;
  seekTo(opts: { positionMs: number }): Promise<void>;
  skipTo(opts: { index: number }): Promise<void>; // tap in queue: reasonEnd fwdbtn, reasonStart clickrow
  addNext(opts: { items: TrackItem[]; context?: PlayContext }): Promise<void>;
  addToQueue(opts: { items: TrackItem[]; context?: PlayContext }): Promise<void>;
  removeAt(opts: { index: number }): Promise<void>;
  move(opts: { from: number; to: number }): Promise<void>;
  clearQueue(): Promise<void>;                    // ends the current play with endplay
  setShuffle(opts: { enabled: boolean }): Promise<void>;
  setRepeat(opts: { mode: RepeatMode }): Promise<void>;
  /** Playback rate 0.5–2.0; pitch is preserved. */
  setSpeed(opts: { speed: number }): Promise<void>;
  /**
   * Sleep timer in the native player so it keeps running with the screen off. minutes 0 = off;
   * otherwise 1–180. finishSong lets the current song end before pausing.
   */
  setSleepTimer(opts: { minutes: number; finishSong: boolean }): Promise<void>;
  extendSleepTimer(opts: { minutes: number }): Promise<void>;
  cancelSleepTimer(): Promise<void>;
  getState(): Promise<PlayerState>;
  getQueue(): Promise<QueueState>;

  /* ---------- casting ---------- */
  /** Start the "Play on" scan (Chromecast routes + DLNA SSDP). Devices arrive as 'castDevices'. */
  startCastDiscovery(): Promise<void>;
  stopCastDiscovery(): Promise<void>;
  /** Move the current queue/index/position to a device from the latest 'castDevices' event. */
  castTo(opts: { id: string }): Promise<void>;
  stopCasting(): Promise<void>;
  /** 0..100 volume on the active renderer. */
  setCastVolume(opts: { volume: number }): Promise<void>;
  /**
   * Desktop (Linux): allow the relay port through the firewall. pkexec asks for the system
   * password; the port and subnet come from the 'castFirewall' event, never from the user.
   */
  castAllowFirewall(opts: {
    tool: 'ufw' | 'firewalld';
    port: number;
    subnet: string;
  }): Promise<{ ok: boolean; error?: string }>;
  /** Desktop: retry the cast the firewall blocked; port pins the relay to the allowed port. */
  retryCast(port?: number): Promise<void>;

  /** Plays, newest first. Includes the in-progress play (end === null) at the top if any. */
  getPlays(opts: { limit: number; beforeStart?: string; sinceStart?: string }): Promise<{ plays: PlayEvent[] }>;
  deletePlay(opts: { id: string }): Promise<void>;
  clearPlays(): Promise<void>;
  /** Pending Navidrome scrobbles that failed and will be retried when online. */
  getScrobbleQueue(): Promise<{ pending: number }>;

  /** Lyrics tab / full-screen lyrics opened or closed; counted while playing. */
  setLyricsVisible(opts: { visible: boolean }): Promise<void>;
  /** Star/rating action from the UI; updates the open record when it is that song. */
  noteRating(opts: { songId: string; starred?: boolean; rating?: number }): Promise<void>;

  /** Replay server + device token + hardware-name privacy switches. */
  setReplayConfig(opts: {
    server: string;
    token: string;
    sendOutputNames: boolean;
    sendModel: boolean;
    /** Poll for remote commands while the app/service is alive (default on). */
    allowRemoteControl?: boolean;
  }): Promise<void>;
  /** Upload waiting records now; resolves with the status after the attempt. */
  syncNow(): Promise<SyncStatus>;
  getSyncStatus(): Promise<SyncStatus>;
  /** Clear rejection marks and upload those records again. */
  retryRejected(): Promise<SyncStatus>;

  /* ---------- handoff / remote control ---------- */
  /** Other devices' sessions from the last 12 h, newest first. */
  getSessions(): Promise<{ sessions: RemoteSession[] }>;
  /** Word-synced lyrics generated on the Replay server (null when there are none). */
  getWordLyrics(opts: { songId: string }): Promise<{ lyrics: unknown | null }>;
  /** Ask Replay to generate word-synced lyrics for this song; status is queued/processing/done. */
  requestWordSync(opts: {
    songId: string;
    title: string;
    artist: string;
    album?: string;
  }): Promise<{ status: string }>;
  /** Word-sync requests on the Replay server, newest first. */
  getWordSyncRequests(): Promise<WordSyncOverview>;
  /** Copy this device's session queue/position here, start playing, and tell it to pause. */
  takeover(opts: { deviceId: string }): Promise<void>;
  /** One-shot transport command for another device. */
  sendCommand(opts: { deviceId: string; command: RemoteCommand }): Promise<void>;
  /** DELETE this device's published session (logout, app close). */
  deleteSession(): Promise<void>;

  /**
   * Compare the installed Android app with the build published by the Replay server
   * (GET /api/app/android). {available:false, reason:'no-server'} when Settings → Replay has no
   * server. Never installs anything.
   */
  checkForUpdate(): Promise<AppUpdateCheck>;
  /**
   * Download the release found by checkForUpdate() into the app cache, verify its SHA-256 and
   * resolve once it is ready. Progress arrives as 'update' events.
   */
  downloadUpdate(): Promise<{ state: string }>;
  /**
   * Open the system installer. On Android 8+ without the "install unknown apps" permission this
   * opens the per-app Settings screen and resolves {state:'needsPermission'}; the install resumes
   * on the next app resume.
   */
  installUpdate(): Promise<{ state: string }>;

  download(opts: { items: TrackItem[]; group: DownloadGroup }): Promise<void>;
  getDownloads(): Promise<{ tracks: DownloadedTrack[]; usedBytes: number; freeBytes: number }>;
  deleteDownloads(opts: { ids: string[] }): Promise<void>;
  deleteAllDownloads(): Promise<void>;
  setDownloadSettings(settings: DownloadSettings): Promise<void>;
  getDownloadSettings(): Promise<DownloadSettings>;

  getNetwork(): Promise<NetworkState>;
  /** Dominant colours of an image (any URL or local path), via androidx.palette. Up to 5 hex strings, vivid first. */
  getImageColors(opts: { url: string }): Promise<{ colors: string[] }>;

  /**
   * Turn the 'levels' stream on while an audio-reactive screen is visible and the app is in the
   * foreground; off otherwise (it costs a little CPU and bridge traffic).
   */
  setVisualizer(opts: { enabled: boolean }): Promise<void>;
  /** 'levels': ~30 times per second while enabled and playing; one all-zero event on pause. */
  addListener(event: 'levels', fn: (l: AudioLevels) => void): Promise<PluginListenerHandle>;

  /** 'state': on every change and every 1 s while playing. */
  addListener(event: 'state', fn: (s: PlayerState) => void): Promise<PluginListenerHandle>;
  /** 'queue': whenever the queue or its order changes. */
  addListener(event: 'queue', fn: (q: QueueState) => void): Promise<PluginListenerHandle>;
  /** 'play': a play record was opened, updated (every 10 s) or closed. */
  addListener(event: 'play', fn: (p: PlayEvent) => void): Promise<PluginListenerHandle>;
  /** 'downloads': progress or status change of a download. */
  addListener(event: 'downloads', fn: (d: { track: DownloadedTrack }) => void): Promise<PluginListenerHandle>;
  addListener(event: 'network', fn: (n: NetworkState) => void): Promise<PluginListenerHandle>;
  /** 'sync': Replay upload status changed (counts, last error, last sync). */
  addListener(event: 'sync', fn: (s: SyncStatus) => void): Promise<PluginListenerHandle>;
  /** 'update': download/verify/install progress of the self-update. */
  addListener(event: 'update', fn: (u: AppUpdateProgress) => void): Promise<PluginListenerHandle>;
  /** 'toast': a short message from the native side (e.g. "Continued on <device>"). */
  addListener(event: 'toast', fn: (t: { text: string }) => void): Promise<PluginListenerHandle>;
  /** 'castDevices': the current Chromecast/DLNA list while the "Play on" sheet is open. */
  addListener(
    event: 'castDevices',
    fn: (d: { devices: CastDevice[]; scanning: boolean }) => void,
  ): Promise<PluginListenerHandle>;
  /** 'castFirewall': the last cast stopped because the Linux firewall blocks the relay port. */
  addListener(
    event: 'castFirewall',
    fn: (f: CastFirewallNotice) => void,
  ): Promise<PluginListenerHandle>;

  /** Native diagnostics ring buffer (last 300 lines, newest last). */
  getDiagnostics(): Promise<{ lines: string[] }>;
  clearDiagnostics(): Promise<void>;

  /**
   * Battery breakdown: per local day (last 7) and for the current session: CPU and wall time by
   * foreground/background × screen on/off × playing/idle, plus visualizer, dot animation, lyrics,
   * downloads, network, wake locks and battery percent drops. Android's own battery page only
   * shows the totals; this is the app's attribution.
   */
  getEnergyStats(): Promise<EnergyReport>;
  resetEnergyStats(): Promise<void>;
  /** WebView deltas (dot-matrix frames/time, lyrics overlay) added to the same day buckets. */
  reportEnergy(deltas: EnergyJsDelta): Promise<void>;
}

const plugin = registerPlugin<ReplayPlayerPlugin>('ReplayPlayer', {
  web: () => import('./player-web').then((m) => new m.ReplayPlayerWeb()),
});

/**
 * Log rejected bridge calls into the JS diagnostics buffer. The native side logs every call it
 * receives; this catches the ones that never get there (plugin not ready, bad argument, a web
 * fallback rejection). Wrapping the proxy keeps every caller unwrapped.
 */
const LOGGED_METHODS = new Set<string>([
  'configure', 'setQueue', 'play', 'pause', 'toggle', 'next', 'previous', 'seekTo', 'skipTo',
  'addNext', 'addToQueue', 'removeAt', 'move', 'clearQueue', 'setShuffle', 'setRepeat',
  'setSpeed', 'setSleepTimer', 'extendSleepTimer', 'cancelSleepTimer',
  'getState', 'getQueue', 'getPlays', 'deletePlay', 'clearPlays', 'getScrobbleQueue',
  'setLyricsVisible', 'noteRating', 'setReplayConfig', 'syncNow', 'getSyncStatus', 'retryRejected',
  'startCastDiscovery', 'stopCastDiscovery', 'castTo', 'stopCasting', 'setCastVolume',
  'getSessions', 'takeover', 'sendCommand', 'deleteSession',
  'requestWordSync', 'getWordSyncRequests',
  'checkForUpdate', 'downloadUpdate', 'installUpdate',
  'download',
  'getDownloads', 'deleteDownloads', 'deleteAllDownloads', 'setDownloadSettings',
  'getDownloadSettings', 'getNetwork', 'getImageColors', 'setVisualizer', 'addListener',
  'getDiagnostics', 'clearDiagnostics', 'getEnergyStats', 'resetEnergyStats', 'reportEnergy',
]);

export const ReplayPlayer: ReplayPlayerPlugin = new Proxy(plugin, {
  get(target, property, receiver) {
    const value = Reflect.get(target, property, receiver);
    if (typeof value !== 'function' || typeof property !== 'string' || !LOGGED_METHODS.has(property)) {
      return typeof value === 'function' ? value.bind(target) : value;
    }
    return (...args: unknown[]) => {
      let result: unknown;
      try {
        result = (value as (...a: unknown[]) => unknown).apply(target, args);
      } catch (err) {
        diagLog(`ReplayPlayer.${property} threw: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
      if (result && typeof (result as Promise<unknown>).then === 'function') {
        return (result as Promise<unknown>).catch((err: unknown) => {
          diagLog(
            `ReplayPlayer.${property} rejected: ${err instanceof Error ? err.message : String(err)}`,
          );
          throw err;
        });
      }
      return result;
    };
  },
});
