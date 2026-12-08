/**
 * Browser fallback for the native ReplayPlayer plugin: an <audio> element, an in-memory queue and
 * the same tracking rules (msPlayed only while playing, reasons, seeks, ULID ids) kept in
 * localStorage. Lets the UI run with `npm run dev` without Android.
 *
 * Downloads are fetched into memory (bytes only, no playback from the local copy) so the download
 * manager and the QA click-through can be exercised in a browser. They last until reload.
 */

import { WebPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import { clearDiagLines, diagLines, diagLog, stripQuery } from '../diag';
import { desktopApi, isDesktop } from '../desktop';
import { setOutputLatencyMs } from './output-latency';
import type {
  DesktopCastItem,
  DesktopCastStartOptions,
  DesktopCastStatus,
  DesktopDownloadedTrack,
  DesktopPlatformInfo,
} from '../desktop';
import type {
  AppUpdateCheck,
  AudioLevels,
  CastDevice,
  DeviceInfo,
  DownloadGroup,
  DownloadSettings,
  DownloadedTrack,
  EnergyContextStats,
  EnergyJsDelta,
  EnergyReport,
  EnergyStats,
  NetworkState,
  PlayContext,
  PlayEvent,
  PlayerConfig,
  PlayerState,
  QueueState,
  ReasonEnd,
  ReasonStart,
  RepeatMode,
  ReplayPlayerPlugin,
  SyncStatus,
  AppUpdateProgress,
  RemoteCommand,
  RemoteSession,
  SessionTrack,
  TrackItem,
  WordSyncOverview,
  WordSyncRequest,
} from './player';

const STORE_KEY = 'rp.web.plays.v1';
const SESSION_KEY = 'rp.web.session.v1';
const REPLAY_CONFIG_KEY = 'rp.web.replay.v1';
const REPLAY_DEVICE_KEY = 'rp.web.device.v1';
const REPLAY_TOKEN_SECRET = 'replay.token';
const DESKTOP_DEVICE_KEY = 'device.id';
const MAX_STORED = 5000;
const ULID_CHARS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

interface WebReplayConfig {
  server: string;
  token: string;
  sendOutputNames: boolean;
  sendModel: boolean;
  allowRemoteControl: boolean;
}

interface StoredSession {
  items: TrackItem[];
  baseItems: TrackItem[];
  index: number;
  positionMs: number;
  shuffle: boolean;
  repeat: RepeatMode;
}

function ulid(): string {
  let time = Date.now();
  let stamp = '';
  for (let i = 0; i < 10; i++) {
    stamp = ULID_CHARS[time % 32] + stamp;
    time = Math.floor(time / 32);
  }
  let random = '';
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  for (let i = 0; i < 16; i++) random += ULID_CHARS[bytes[i] % 32];
  return stamp + random;
}

function idleState(): PlayerState {
  return {
    playing: false,
    buffering: false,
    index: -1,
    current: null,
    positionMs: 0,
    durationMs: 0,
    shuffle: false,
    repeat: 'off',
    fromDownload: false,
    speed: 1,
    sleep: { endsAtMs: null, finishSong: false, waitingForSongEnd: false },
    cast: null,
    castAvailable: true,
  };
}

/* ---------- casting helpers ---------- */

const CAST_MIME: Record<string, string> = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  alac: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  wave: 'audio/wav',
  wma: 'audio/x-ms-wma',
};

/** Original file suffix, from the track metadata or the stream URL. */
function castSuffix(item: TrackItem): string {
  const suffix = String(item.suffix ?? '').toLowerCase();
  if (/^[a-z0-9]{1,8}$/.test(suffix)) return suffix;
  try {
    const url = new URL(item.streamUrl);
    const format = url.searchParams.get('format');
    if (format) return format.toLowerCase();
    const ext = /\.([a-z0-9]{1,6})$/i.exec(url.pathname);
    if (ext) return ext[1].toLowerCase();
  } catch {
    // ignore malformed URLs; the native bridge validates them
  }
  return '';
}

function castContentType(item: TrackItem): string {
  const suffix = castSuffix(item);
  return CAST_MIME[suffix] ?? '';
}

/** MP3 320 fallback URL (same query rewrite as the Android relay). */
function castTranscodeUrl(item: TrackItem): string {
  try {
    const url = new URL(item.streamUrl);
    url.searchParams.delete('format');
    url.searchParams.delete('maxBitRate');
    url.searchParams.set('format', 'mp3');
    url.searchParams.set('maxBitRate', '320');
    return url.toString();
  } catch {
    return item.streamUrl;
  }
}

function todayKey(): string {
  const now = new Date();
  const month = String(now.getMonth() + 1).padStart(2, '0');
  const day = String(now.getDate()).padStart(2, '0');
  return `${now.getFullYear()}-${month}-${day}`;
}

function emptyContexts(): EnergyContextStats[] {
  const out: EnergyContextStats[] = [];
  for (const context of ['fg', 'bg-on', 'bg-off'] as const) {
    for (const playing of [false, true]) {
      out.push({ context, playing, wallMs: 0, cpuMs: 0, batteryDrop: 0 });
    }
  }
  return out;
}

/** Browser stand-in for the native battery counters: zeros until the JS meter reports. */
function emptyEnergy(date = todayKey(), sinceMs = Date.now()): EnergyStats {
  return {
    date,
    sinceMs,
    wallMs: 0,
    cpuMs: 0,
    playbackMs: 0,
    playbackStreamMs: 0,
    playbackLocalMs: 0,
    contexts: emptyContexts(),
    batteryDrop: 0,
    batteryLevel: -1,
    charging: false,
    chargingMs: 0,
    wakeMediaMs: 0,
    wakeDownloadMs: 0,
    downloadBytes: 0,
    downloadServiceMs: 0,
    otherBytes: 0,
    vizFgMs: 0,
    vizBgMs: 0,
    vizFrames: 0,
    vizFgFrames: 0,
    vizBgFrames: 0,
    dotFrames: 0,
    dotAnimMs: 0,
    dotSettledMs: 0,
    lyricsMs: 0,
    lyricsTicks: 0,
  };
}

function cloneEnergy(stats: EnergyStats): EnergyStats {
  return {
    ...stats,
    contexts: stats.contexts.map((context) => ({ ...context })),
  };
}

/** Beat = bass power this far above its ~1 s average. Power ≈ amplitude², so this matches the
 *  phone's amplitude ratio (1.18² ≈ 1.4) minus a little for the analyser's own smoothing. */
const WEB_BEAT_RATIO = 1.35;
const BEAT_MIN_GAP_MS = 260;

/* Vocal estimate: mid minus a scaled side, summed over the singing range only. Mirrors the
 * phone's LevelAnalyzer so both platforms drive the dots the same way. */
const VOCAL_LOW_HZ = 250;
const VOCAL_HIGH_HZ = 4000;
const VOCAL_CORE_LOW_HZ = 300;
const VOCAL_CORE_HIGH_HZ = 3400;
const VOCAL_SIDE_K = 1.2;
const VOCAL_CORE_GAIN = 1.5;
const VOCAL_ATTACK_S = 0.03;
const VOCAL_RELEASE_S = 0.15;

export class ReplayPlayerWeb extends WebPlugin implements ReplayPlayerPlugin {
  private audio: HTMLAudioElement | null = null;
  private queue: TrackItem[] = [];
  private baseQueue: TrackItem[] = [];
  private index = -1;
  private shuffleOn = false;
  private repeat: RepeatMode = 'off';
  private config: PlayerConfig | null = null;
  private state: PlayerState = idleState();
  private currentPlay: PlayEvent | null = null;
  private reasonStart: ReasonStart = 'unknown';
  private msPlayed = 0;
  private lastMediaTime = 0;
  private settingSrc = false;
  private scrobbled = false;
  private pausedAt = 0;
  private pauseTimer: ReturnType<typeof setTimeout> | null = null;
  private tickTimer: ReturnType<typeof setInterval> | null = null;
  private sessionSaveTimer: ReturnType<typeof setTimeout> | null = null;
  private saveTick = 0;
  private downloadSettings: DownloadSettings = { wifiOnly: true, limitBytes: 0 };

  /* EVENTS.md v2: lyrics visibility, seek anchor and buffering clock. */
  private lyricsVisible = false;
  private bufferingStartedAt = 0;

  /* Replay upload (same rules as the native EventUploader). */
  private replayConfig: WebReplayConfig = {
    server: '',
    token: '',
    sendOutputNames: true,
    sendModel: true,
    allowRemoteControl: true,
  };
  private lastSyncAt: string | null = null;
  private lastSyncError: string | null = null;
  private syncPromise: Promise<SyncStatus> | null = null;
  private syncDebounce: ReturnType<typeof setTimeout> | null = null;

  /* Handoff / remote control (same rules as the native SessionSync). */
  private sessionPublishTimer: ReturnType<typeof setTimeout> | null = null;
  private sessionTicker: ReturnType<typeof setInterval> | null = null;
  private commandLoop: Promise<void> | null = null;
  private sessionStateKey = '';

  /* Playback rate (pitch preserved) and crossfade/gapless configuration. */
  private playbackSpeed = 1;
  private crossfadeSeconds = 0;
  private crossfadeSkipAlbums = true;

  /* Sleep timer: not persisted, mirror of the native service. */
  private sleepEndsAtMs: number | null = null;
  private sleepFinishSong = false;
  private sleepWaitingForSongEnd = false;
  private sleepTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepFadeStartTimer: ReturnType<typeof setTimeout> | null = null;
  private sleepFadeTimer: ReturnType<typeof setInterval> | null = null;
  private sleepFadeStartedAt = 0;
  private sleepFadeDurationMs = 0;
  private sleepFadeDone = false;

  /* Web crossfade: a second <audio> plays the outgoing tail while the main one starts the next. */
  private crossfadeTail: HTMLAudioElement | null = null;
  private crossfadeActive = false;
  private crossfadeStartedAt = 0;
  private crossfadeDurationMs = 0;
  private crossfadeTickTimer: ReturnType<typeof setInterval> | null = null;

  /* Browser downloads: metadata + bytes kept in memory, fetches can be aborted. */
  private webDownloads = new Map<string, DownloadedTrack>();
  private webTransfers = new Map<string, AbortController>();

  /* Desktop shell: durable records/downloads, secrets, media keys and window title. */
  private desktop = desktopApi;
  private desktopReady: Promise<void> | null = null;
  private desktopRecords: PlayEvent[] = [];
  private desktopRecordQueue: Promise<unknown> = Promise.resolve();
  private desktopDownloads = new Map<string, DownloadedTrack>();
  private desktopPaths = new Map<string, { path: string; coverPath?: string }>();
  private desktopDevice: DeviceInfo | null = null;
  private desktopOutput: PlayEvent['output'] = { type: 'speaker' };
  private desktopTitle = '';
  private mediaSessionReady = false;
  private lastExternalAction = new Map<string, number>();
  private volume = 1;

  /* Casting (desktop shell: Chromecast/DLNA through the main-process relay). */
  private castActive = false;
  private castDeviceId = '';
  private castDeviceName = '';
  private castType: 'chromecast' | 'dlna' = 'dlna';
  private castVolume = 0;
  private castPlaying = false;
  private castLastPositionMs = 0;
  private castEnded = false;
  private castWasEnded = false;
  private castForceAdopt = false;
  private castPendingStart: ReasonStart = 'trackdone';
  private castPendingEnd: ReasonEnd = 'trackdone';
  private castRelayPort = 0;
  /** Last cast request, so a firewall fix can retry the exact same queue and position. */
  private lastCastOptions: DesktopCastStartOptions | null = null;

  /* Browser energy meter: what the native side would attribute, minus anything OS-level. */
  private readonly energyStartedAt = Date.now();
  private energyToday: EnergyStats = emptyEnergy(todayKey(), this.energyStartedAt);

  /* Visualizer: an AnalyserNode on the <audio> element when possible, a gentle synthetic signal
     otherwise, so `npm run dev` shows the audio-reactive dots without a native bridge. */
  private visualizer = false;
  private levelsTimer: ReturnType<typeof setInterval> | null = null;
  private bassAverage = 0;
  private lastLevelsAt = 0;
  private audioCtx: AudioContext | null = null;

  /** The audio graph's output delay, so word-synced lyrics can run that much ahead. */
  private noteOutputLatency(): void {
    const ctx = this.audioCtx;
    if (!ctx) return;
    const seconds = (ctx.baseLatency || 0) + (('outputLatency' in ctx ? ctx.outputLatency : 0) || 0);
    setOutputLatencyMs(seconds * 1000);
  }
  private analyser: AnalyserNode | null = null;
  private analyserTried = false;
  private timeData: Uint8Array<ArrayBuffer> | null = null;
  private freqData: Uint8Array<ArrayBuffer> | null = null;
  /* Mid/side analysers for the vocal estimate: same FFT range as the main analyser. */
  private midAnalyser: AnalyserNode | null = null;
  private sideAnalyser: AnalyserNode | null = null;
  private midFreqData: Uint8Array<ArrayBuffer> | null = null;
  private sideFreqData: Uint8Array<ArrayBuffer> | null = null;
  private vocalLo = 0;
  private vocalHi = 0;
  private vocalWeight: Float32Array = new Float32Array(0);
  private vocalWeightSum = 1;
  private vocalValue = 0;
  private silentEmitted = false;
  private lastBeatAt = 0;
  private synthPhase = 0;
  private lastSynthAt = 0;

  constructor() {
    super();
    if (isDesktop) {
      this.desktopReady = this.initDesktop();
      this.setupDesktopIntegration();
    } else {
      this.loadReplayConfig();
      this.restoreSession();
    }
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => {
        this.saveSession();
        if (this.currentPlay) this.closePlay('appclose');
        void this.deleteSession();
      });
      window.addEventListener('online', () => {
        this.emitNetwork();
        void this.syncNow();
      });
      window.addEventListener('offline', () => this.emitNetwork());
      this.tickTimer = setInterval(() => this.tick(), 1000);
      this.crossfadeTickTimer = setInterval(() => this.tickCrossfade(), 250);
      // The native service uploads every 15 minutes while it lives; mirror that here.
      setInterval(() => void this.syncNow(), 15 * 60 * 1000);
      if (!isDesktop && this.replayConfig.server) {
        void this.syncNow();
        this.restartSessionSync();
      }
    }
  }

  /* ---------- desktop bootstrap ---------- */

  private async initDesktop(): Promise<void> {
    const d = this.desktop;
    if (!d) return;
    try {
      const session = await d.kvGet(SESSION_KEY);
      if (session) this.applyStoredSession(session);
    } catch {
      // keep the empty queue
    }
    try {
      await this.loadDesktopRecords();
    } catch {
      this.desktopRecords = [];
    }
    try {
      const [platform, savedConfig, token] = await Promise.all([
        d.platformInfo(),
        d.kvGet(REPLAY_CONFIG_KEY),
        d.secretGet(REPLAY_TOKEN_SECRET),
      ]);
      this.desktopDevice = await this.desktopDeviceInfo(platform);
      const config = (savedConfig ?? {}) as Partial<WebReplayConfig>;
      this.replayConfig = {
        server: String(config.server ?? '').trim().replace(/\/+$/, ''),
        token: String(token ?? '').trim(),
        sendOutputNames: config.sendOutputNames !== false,
        sendModel: config.sendModel !== false,
        allowRemoteControl: config.allowRemoteControl !== false,
      };
    } catch {
      // defaults are fine; configure() will arrive from the app
    }
    try {
      await this.refreshDesktopDownloads();
    } catch {
      // the download manager stays empty until the next event
    }
    this.refreshDesktopOutput();
    this.updateDesktopTitle(this.state.current);
    if (this.replayConfig.server && this.replayConfig.token) {
      void this.syncNow();
      this.restartSessionSync();
    }
  }

  private async desktopDeviceInfo(platform: DesktopPlatformInfo): Promise<DeviceInfo> {
    const d = this.desktop;
    let id = '';
    if (d) {
      try {
        const saved = await d.kvGet(DESKTOP_DEVICE_KEY);
        if (typeof saved === 'string' && saved) id = saved;
      } catch {
        // make one below
      }
    }
    if (!id) {
      id = typeof crypto !== 'undefined' && crypto.randomUUID ? crypto.randomUUID() : ulid();
      if (d) void d.kvSet(DESKTOP_DEVICE_KEY, id).catch(() => undefined);
    }
    let kind: DeviceInfo['kind'] = platform.kind === 'laptop' ? 'laptop' : 'desktop';
    // Windows reports "desktop"; the Battery API refines it to a laptop when there is a battery.
    if (kind === 'desktop') {
      try {
        const nav = navigator as Navigator & {
          getBattery?: () => Promise<{ charging: boolean; level: number }>;
        };
        const battery = await nav.getBattery?.();
        // Chromium reports a synthetic 100% charging battery on desktops too; only trust a
        // battery that is discharging or not full.
        if (battery && (!battery.charging || battery.level < 1)) kind = 'laptop';
      } catch {
        // no battery information: keep desktop
      }
    }
    return {
      id,
      kind,
      model: platform.model || undefined,
      os: `${platform.platform.charAt(0).toUpperCase() + platform.platform.slice(1)} ${platform.osRelease}`.trim(),
      appVersion: platform.version,
    };
  }

  private setupDesktopIntegration(): void {
    const d = this.desktop;
    if (!d) return;
    this.setupMediaSessionHandlers();
    try {
      d.onMediaKey((action) => {
        this.runExternalAction(action, () => this.desktopAction(action));
      });
      d.onTrayAction((action) => {
        const mapped = action === 'play-pause' ? 'playpause' : action;
        this.runExternalAction(mapped, () => this.desktopAction(mapped));
      });
      d.onDownloadProgress((progress) => this.handleDesktopDownloadProgress(progress));
      d.onCastDevices((event) => {
        this.notifyListeners('castDevices', {
          devices: event.devices ?? [],
          scanning: Boolean(event.scanning),
        });
      });
      d.onCastStatus((status) => this.applyCastStatus(status));
    } catch {
      // the shell bridge is best effort
    }
  }

  private desktopAction(action: string): Promise<void> {
    switch (action) {
      case 'playpause':
        return this.toggle();
      case 'next':
        return this.next();
      case 'previous':
        return this.previous();
      case 'stop':
        this.cancelCrossfade();
        this.audio?.pause();
        if (this.audio) this.audio.currentTime = 0;
        return this.pause();
      default:
        return Promise.resolve();
    }
  }

  /** Drop duplicate events: a media key can reach both MPRIS and globalShortcut. */
  private runExternalAction(action: string, run: () => Promise<void> | void): void {
    const now = Date.now();
    const last = this.lastExternalAction.get(action) ?? 0;
    if (now - last < 300) return;
    this.lastExternalAction.set(action, now);
    void Promise.resolve()
      .then(run)
      .catch(() => undefined);
  }

  private refreshDesktopOutput(): void {
    this.desktopOutput = { type: 'speaker' };
    const media = typeof navigator !== 'undefined' ? navigator.mediaDevices : undefined;
    if (!media?.enumerateDevices) return;
    void media
      .enumerateDevices()
      .then((devices) => {
        const label = devices
          .find((device) => device.kind === 'audiooutput' && device.label.trim())
          ?.label.trim();
        if (label) this.desktopOutput = { type: 'speaker', name: label };
      })
      .catch(() => undefined);
  }

  /* ---------- audio ---------- */

  private getAudio(): HTMLAudioElement {
    if (!this.audio) {
      const audio = new Audio();
      // CORS mode, so routing it through Web Audio (the dot analyser) doesn't taint it: a
      // cross-origin element without this plays as silence once connected to an AudioContext.
      // Navidrome and the desktop media:// scheme both send Access-Control-Allow-Origin.
      audio.crossOrigin = 'anonymous';
      audio.preload = 'auto';
      audio.volume = this.volume;
      this.applyPlaybackRate(audio);
      audio.addEventListener('timeupdate', () => this.onTimeUpdate());
      audio.addEventListener('play', () => {
        if (this.castActive) return;
        this.state.playing = true;
        this.pausedAt = 0;
        this.clearPauseTimer();
        this.scrobbled = this.currentPlay?.localScrobbled ?? false;
        this.ensureAnalyser();
        this.emitState();
      });
      audio.addEventListener('pause', () => {
        if (this.castActive) return;
        if (this.audio && this.audio.ended) return;
        this.state.playing = false;
        this.pausedAt = Date.now();
        this.schedulePauseTimeout();
        this.saveSession();
        this.emitSilentLevels();
        this.emitState();
      });
      audio.addEventListener('waiting', () => {
        this.state.buffering = true;
        if (this.currentPlay && !this.bufferingStartedAt) this.bufferingStartedAt = Date.now();
        this.emitState();
      });
      audio.addEventListener('playing', () => {
        this.state.buffering = false;
        this.settleBuffering();
        this.emitState();
      });
      audio.addEventListener('ended', () => this.onEnded());
      audio.addEventListener('error', () => {
        this.state.error = 'This track could not be played.';
        this.state.playing = false;
        this.state.buffering = false;
        this.emitState();
      });
      audio.addEventListener('seeking', () => {
        this.lastMediaTime = audio.currentTime;
      });
      this.audio = audio;
    }
    return this.audio;
  }

  private ensureAnalyser(): void {
    if (this.analyser || this.analyserTried || !this.audio) return;
    this.analyserTried = true;
    const sourceUrl = this.audio.src;
    if (!sourceUrl) return;
    void this.setupAnalyser(sourceUrl);
  }

  private async setupAnalyser(sourceUrl: string): Promise<void> {
    // Probe CORS first: routing cross-origin media through Web Audio without CORS headers would
    // silence playback. When the probe fails we keep the synthetic fallback instead.
    try {
      const probe = await fetch(sourceUrl, { headers: { Range: 'bytes=0-1' } });
      if (!probe.ok) return;
      try {
        await probe.body?.cancel();
      } catch {
        // ignore
      }
    } catch {
      return;
    }
    const Ctor =
      window.AudioContext ??
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    // Never connect an element that isn't in CORS mode: its output would be silenced.
    if (!Ctor || !this.audio || this.audio.crossOrigin !== 'anonymous') return;
    const ctx = new Ctor();
    try {
      if (ctx.state === 'suspended') await ctx.resume();
    } catch {
      // ignore
    }
    if (ctx.state !== 'running') {
      // Created outside a user gesture: routing the <audio> through a suspended graph would mute
      // it, so keep the synthetic signal and let a later play gesture try again.
      void ctx.close().catch(() => undefined);
      this.analyserTried = false;
      return;
    }
    try {
      const analyser = ctx.createAnalyser();
      analyser.fftSize = 512;
      analyser.smoothingTimeConstant = 0.72;
      // The default range (-100..-30 dB) clips mastered music: the bass bins sat at 255 all the
      // time, so every frame looked like a beat. -90..-10 dB leaves headroom for onsets.
      analyser.minDecibels = -90;
      analyser.maxDecibels = -10;
      const source = ctx.createMediaElementSource(this.audio);
      source.connect(analyser);
      analyser.connect(ctx.destination);

      // Mid/side branches for the vocal estimate. They only feed analysers; a zero-gain node
      // keeps them pulled by the graph without adding mid+side (= left) to the speakers.
      const mid = ctx.createAnalyser();
      const side = ctx.createAnalyser();
      for (const node of [mid, side]) {
        node.fftSize = 512;
        node.smoothingTimeConstant = 0.72;
        node.minDecibels = -90;
        node.maxDecibels = -10;
      }
      const splitter = ctx.createChannelSplitter(2);
      const midL = ctx.createGain();
      const midR = ctx.createGain();
      const sideL = ctx.createGain();
      const sideR = ctx.createGain();
      midL.gain.value = 0.5;
      midR.gain.value = 0.5;
      sideL.gain.value = 0.5;
      sideR.gain.value = -0.5;
      source.connect(splitter);
      splitter.connect(midL, 0);
      splitter.connect(midR, 1);
      splitter.connect(sideL, 0);
      splitter.connect(sideR, 1);
      midL.connect(mid);
      midR.connect(mid);
      sideL.connect(side);
      sideR.connect(side);
      const silent = ctx.createGain();
      silent.gain.value = 0;
      mid.connect(silent);
      side.connect(silent);
      silent.connect(ctx.destination);

      this.audioCtx = ctx;
      this.noteOutputLatency();
      this.analyser = analyser;
      this.midAnalyser = mid;
      this.sideAnalyser = side;
      this.timeData = new Uint8Array(analyser.fftSize);
      this.freqData = new Uint8Array(analyser.frequencyBinCount);
      this.midFreqData = new Uint8Array(mid.frequencyBinCount);
      this.sideFreqData = new Uint8Array(side.frequencyBinCount);
      // Vocal bin range and weighting, derived from this context's sample rate.
      const binHz = ctx.sampleRate / 2 / mid.frequencyBinCount;
      this.vocalLo = Math.max(1, Math.floor(VOCAL_LOW_HZ / binHz));
      this.vocalHi = Math.min(mid.frequencyBinCount - 1, Math.ceil(VOCAL_HIGH_HZ / binHz));
      const weight = new Float32Array(mid.frequencyBinCount);
      let weightSum = 0;
      for (let i = this.vocalLo; i <= this.vocalHi; i++) {
        const hz = (i + 0.5) * binHz;
        const w = hz >= VOCAL_CORE_LOW_HZ && hz <= VOCAL_CORE_HIGH_HZ ? VOCAL_CORE_GAIN : 1;
        weight[i] = w;
        weightSum += w;
      }
      this.vocalWeight = weight;
      this.vocalWeightSum = Math.max(1, weightSum);
      this.vocalValue = 0;
    } catch {
      // Some browsers refuse a media source; the synthetic fallback keeps the dots moving.
      this.analyser = null;
      this.midAnalyser = null;
      this.sideAnalyser = null;
      void ctx.close().catch(() => undefined);
    }
  }

  private emitSilentLevels(): void {
    if (!this.visualizer || this.silentEmitted) return;
    this.silentEmitted = true;
    this.notifyListeners('levels', {
      rms: 0,
      peak: 0,
      bands: [0, 0, 0, 0, 0, 0, 0, 0],
      beat: false,
      vocal: 0,
    });
  }

  private emitLevels(): void {
    if (!this.visualizer) return;
    if (!this.state.playing) {
      this.emitSilentLevels();
      return;
    }
    this.silentEmitted = false;

    const analyser = this.analyser;
    const timeData = this.timeData;
    const freqData = this.freqData;
    if (analyser && timeData && freqData && this.audioCtx?.state === 'running') {
      this.noteOutputLatency();
      analyser.getByteTimeDomainData(timeData);
      let sum = 0;
      let peak = 0;
      for (let i = 0; i < timeData.length; i++) {
        const v = (timeData[i] - 128) / 128;
        sum += v * v;
        const abs = Math.abs(v);
        if (abs > peak) peak = abs;
      }
      const rms = Math.min(1, Math.sqrt(sum / timeData.length) * 2.4);
      analyser.getByteFrequencyData(freqData);
      const nyquist = this.audioCtx.sampleRate / 2;
      const binHz = nyquist / freqData.length;
      const bands: number[] = [];
      const edges = [40, 100, 220, 500, 1000, 2200, 4800, 9000, 14000];
      for (let b = 0; b < 8; b++) {
        const lo = Math.max(0, Math.floor(edges[b] / binHz));
        const hi = Math.min(freqData.length - 1, Math.ceil(edges[b + 1] / binHz));
        let total = 0;
        let count = 0;
        for (let i = lo; i <= hi; i++) {
          total += freqData[i];
          count++;
        }
        bands.push(Math.min(1, (count ? total / count : 0) / 210));
      }
      const bass = (bands[0] + bands[1]) / 2;
      // Onsets need linear energy: the analyser's bytes are decibels, where "louder than average"
      // barely moves. Convert the bass bins (40–220 Hz) back to power and compare that.
      const minDb = analyser.minDecibels;
      const spanDb = analyser.maxDecibels - analyser.minDecibels;
      let power = 0;
      let bins = 0;
      for (let i = Math.max(1, Math.floor(40 / binHz)); i <= Math.ceil(220 / binHz); i++) {
        power += 10 ** ((minDb + (freqData[i] / 255) * spanDb) / 10);
        bins++;
      }
      power = bins ? power / bins : 0;
      const now = performance.now();
      // Onset, like the phone's LevelAnalyzer: a beat is bass jumping clearly above its ~1 s
      // average, not bass merely being loud (that fired several times a second on bassy music).
      const dt = this.lastLevelsAt ? Math.min(0.25, (now - this.lastLevelsAt) / 1000) : 0.016;
      this.lastLevelsAt = now;
      this.bassAverage += (power - this.bassAverage) * (1 - Math.exp(-dt / 1.0));
      const beat =
        bass > 0.12 && power > this.bassAverage * WEB_BEAT_RATIO && now - this.lastBeatAt > BEAT_MIN_GAP_MS;
      if (beat) this.lastBeatAt = now;

      // Vocal estimate: per-bin mid power minus a scaled side power. Wide/panned instruments
      // sit mostly in the side channel, so the residual tracks centred singing. Only the vocal
      // bins are converted from dB bytes back to power, and both arrays are preallocated.
      let vocal: number | undefined;
      const midAnalyser = this.midAnalyser;
      const sideAnalyser = this.sideAnalyser;
      const midData = this.midFreqData;
      const sideData = this.sideFreqData;
      if (midAnalyser && sideAnalyser && midData && sideData && this.vocalHi > this.vocalLo) {
        midAnalyser.getByteFrequencyData(midData);
        sideAnalyser.getByteFrequencyData(sideData);
        let vocalEnergy = 0;
        const weight = this.vocalWeight;
        const midMinDb = midAnalyser.minDecibels;
        const midSpanDb = midAnalyser.maxDecibels - midAnalyser.minDecibels;
        for (let i = this.vocalLo; i <= this.vocalHi; i++) {
          const midPower = 10 ** ((midMinDb + (midData[i] / 255) * midSpanDb) / 10);
          const sidePower = 10 ** ((midMinDb + (sideData[i] / 255) * midSpanDb) / 10);
          const residual = midPower - VOCAL_SIDE_K * sidePower;
          if (residual > 0) vocalEnergy += residual * weight[i];
        }
        // Weighted average bin amplitude: 0..1-ish and, unlike an AGC value, it keeps phrase-to-
        // phrase dynamics so DotMatrix can rank it honestly over the last 30 s.
        const amplitude = Math.sqrt(vocalEnergy / this.vocalWeightSum);
        const tau = amplitude > this.vocalValue ? VOCAL_ATTACK_S : VOCAL_RELEASE_S;
        this.vocalValue += (amplitude - this.vocalValue) * (1 - Math.exp(-dt / tau));
        vocal = this.vocalValue;
      }
      this.notifyListeners('levels', { rms, peak, bands, beat, vocal });
      return;
    }

    // Synthetic fallback: a slow pulse with a little movement in every band.
    const now = performance.now();
    const dt = this.lastSynthAt ? Math.min(0.1, (now - this.lastSynthAt) / 1000) : 1 / 30;
    this.lastSynthAt = now;
    this.synthPhase += dt;
    const t = this.synthPhase;
    const rms = Math.min(1, 0.22 + 0.12 * Math.sin(t * 1.9) + 0.07 * Math.sin(t * 4.7 + 1.2));
    const bands = Array.from({ length: 8 }, (_, i) => {
      const base = 0.16 + 0.1 * Math.sin(t * (0.7 + i * 0.11) + i * 0.9);
      const pulse = Math.max(0, Math.sin(t * 1.05 + i * 0.35)) ** 6 * (0.32 - i * 0.025);
      return Math.max(0, Math.min(1, base + pulse));
    });
    const beat = Math.sin(t * 1.05) > 0.996 && now - this.lastBeatAt > 500;
    if (beat) this.lastBeatAt = now;
    this.notifyListeners('levels', { rms, peak: Math.min(1, rms * 1.35), bands, beat, vocal: rms });
  }

  private emitLevelsFrame = (): void => {
    this.emitLevels();
  };

  private startLevels(): void {
    if (this.levelsTimer) return;
    this.emitLevels();
    this.levelsTimer = setInterval(this.emitLevelsFrame, 33);
  }

  private stopLevels(): void {
    if (this.levelsTimer) {
      clearInterval(this.levelsTimer);
      this.levelsTimer = null;
    }
    if (this.visualizer) this.emitSilentLevels();
  }

  private onTimeUpdate(): void {
    const audio = this.audio;
    const play = this.currentPlay;
    if (this.castActive || !audio || !play) return;
    const t = audio.currentTime;
    const delta = t - this.lastMediaTime;
    this.lastMediaTime = t;
    if (this.settingSrc) return;
    if (this.state.playing && delta > 0 && delta < 2.5) {
      // msPlayed is real listening time, so media time at a higher rate counts less.
      const rate = audio.playbackRate > 0 ? audio.playbackRate : 1;
      const realMs = (delta / rate) * 1000;
      this.msPlayed += realMs;
      play.msPlayed = Math.round(this.msPlayed);
      // EVENTS.md v2: parts of msPlayed. The browser cannot see "screen off"; a hidden tab is
      // the closest equivalent. In the desktop shell the window is not a phone, so only focused,
      // visible time is foreground and screenOffMs stays 0.
      const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
      const focused = typeof document === 'undefined' || document.hasFocus();
      if (visible && (focused || !isDesktop)) {
        play.foregroundMs = Math.round((play.foregroundMs ?? 0) + realMs);
      } else if (!isDesktop) {
        play.screenOffMs = Math.round((play.screenOffMs ?? 0) + realMs);
      }
      if (this.lyricsVisible) play.lyricsMs = Math.round((play.lyricsMs ?? 0) + realMs);
    }
    this.state.positionMs = Math.round(t * 1000);
    if (!Number.isNaN(audio.duration) && audio.duration > 0) {
      this.state.durationMs = Math.round(audio.duration * 1000);
    }
    this.maybeScrobble();
  }

  private tick(): void {
    // While casting the renderer reports position/playing through 'cast-status'.
    if (this.castActive) return;
    const audio = this.audio;
    if (!audio) return;
    if (this.currentPlay && this.state.playing) {
      this.currentPlay.msPlayed = Math.round(this.msPlayed);
      this.notifyListeners('play', { ...this.currentPlay });
    }
    this.state.positionMs = Math.round((audio.currentTime || 0) * 1000);
    this.updatePositionState();
    if (this.currentPlay && this.state.playing) {
      this.emitState();
      this.saveTick += 1;
      if (this.saveTick >= 10) {
        this.saveTick = 0;
        this.saveSession();
      }
    }
  }

  private onEnded(): void {
    const play = this.currentPlay;
    // Sleep timer waiting for the end of the current song: stop here, keep the item, don't advance.
    if (this.sleepWaitingForSongEnd) {
      this.sleepWaitingForSongEnd = false;
      this.sleepFinishSong = false;
      this.sleepEndsAtMs = null;
      this.stopSleepFade(true);
      // The sleep timer stopped playback at the end of the song.
      if (play) this.closePlay('sleeptimer');
      this.state = {
        ...this.state,
        playing: false,
        positionMs: this.state.durationMs,
      };
      this.emitState();
      return;
    }
    if (play) {
      if (this.repeat === 'one') {
        this.closePlay('trackdone');
        this.startTrack(this.index, 'trackdone', 0);
        return;
      }
      this.closePlay('trackdone');
    }
    if (this.queue.length === 0) return;
    if (this.index + 1 < this.queue.length) {
      this.startTrack(this.index + 1, 'trackdone', 0);
    } else if (this.repeat === 'all') {
      this.startTrack(0, 'trackdone', 0);
    } else {
      this.index = -1;
      this.state = {
        ...this.state,
        playing: false,
        index: -1,
        current: null,
        positionMs: 0,
        durationMs: 0,
        error: undefined,
      };
      this.emitState();
      this.emitQueue();
      this.updateDesktopTitle(null);
    }
  }

  /* ---------- tracking ---------- */

  private readStored(): PlayEvent[] {
    if (this.desktop) return [...this.desktopRecords];
    try {
      const raw = localStorage.getItem(STORE_KEY);
      if (!raw) return [];
      const parsed = JSON.parse(raw) as PlayEvent[];
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  private writeStored(plays: PlayEvent[]): void {
    if (this.desktop) {
      const previous = new Map(this.desktopRecords.map((play) => [play.id, JSON.stringify(play)]));
      this.desktopRecords = plays.slice(-MAX_STORED);
      for (const play of this.desktopRecords) {
        if (previous.get(play.id) === JSON.stringify(play)) continue;
        this.queueDesktopRecord(() => this.desktop?.appendRecord(play as unknown as Record<string, unknown>));
      }
      return;
    }
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(plays.slice(-MAX_STORED)));
    } catch {
      // best effort
    }
  }

  private queueDesktopRecord(run: () => Promise<unknown> | undefined): void {
    this.desktopRecordQueue = this.desktopRecordQueue.then(run).catch(() => undefined);
  }

  private async loadDesktopRecords(): Promise<void> {
    const d = this.desktop;
    if (!d) return;
    const all: PlayEvent[] = [];
    let before: string | undefined;
    for (let page = 0; page < 3; page += 1) {
      const list = (await d.listRecords({
        limit: 2000,
        ...(before ? { before } : {}),
      })) as unknown as PlayEvent[];
      all.push(...list);
      if (list.length < 2000) break;
      before = String(list[list.length - 1]?.id ?? '');
      if (!before) break;
    }
    this.desktopRecords = all
      .filter((play) => !play.localDeleted)
      .sort((a, b) => (a.start < b.start ? -1 : a.start > b.start ? 1 : 0))
      .slice(-MAX_STORED);
  }

  /* ---------- session (resume after a reload) ---------- */

  private restoreSession(): void {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return;
      this.applyStoredSession(JSON.parse(raw));
    } catch {
      // best effort
    }
  }

  private applyStoredSession(value: unknown): void {
    try {
      const saved = value as StoredSession;
      if (!saved || !Array.isArray(saved.items) || saved.items.length === 0) return;
      this.queue = saved.items;
      this.baseQueue = Array.isArray(saved.baseItems) && saved.baseItems.length
        ? saved.baseItems
        : [...saved.items];
      this.shuffleOn = Boolean(saved.shuffle);
      this.repeat = saved.repeat === 'all' || saved.repeat === 'one' ? saved.repeat : 'off';
      this.index = Math.max(0, Math.min(this.queue.length - 1, Number(saved.index) || 0));
      const item = this.queue[this.index];
      const positionMs = Math.max(0, Number(saved.positionMs) || 0);
      this.state = {
        ...this.state,
        playing: false,
        buffering: false,
        index: this.index,
        current: item ?? null,
        positionMs,
        durationMs: item?.durationMs ?? 0,
        shuffle: this.shuffleOn,
        repeat: this.repeat,
        error: undefined,
      };
      this.updateDesktopTitle(item ?? null);
      if (isDesktop) this.updateMediaSession();
    } catch {
      // best effort
    }
  }

  private saveSession(): void {
    try {
      const d = this.desktop;
      if (!this.queue.length) {
        if (d) void d.kvDelete(SESSION_KEY).catch(() => undefined);
        else localStorage.removeItem(SESSION_KEY);
        return;
      }
      const session: StoredSession = {
        items: this.queue,
        baseItems: this.baseQueue,
        index: this.index,
        positionMs: this.castActive
          ? this.state.positionMs
          : this.audio
            ? Math.round((this.audio.currentTime || 0) * 1000)
            : this.state.positionMs,
        shuffle: this.shuffleOn,
        repeat: this.repeat,
      };
      if (d) void d.kvSet(SESSION_KEY, session).catch(() => undefined);
      else localStorage.setItem(SESSION_KEY, JSON.stringify(session));
    } catch {
      // best effort
    }
  }

  private scheduleSessionSave(): void {
    if (this.sessionSaveTimer) return;
    this.sessionSaveTimer = setTimeout(() => {
      this.sessionSaveTimer = null;
      this.saveSession();
    }, 500);
  }

  private newPlay(reason: ReasonStart, item: TrackItem, startPositionMs = 0, fromDownload = false): PlayEvent {
    const config = this.config;
    const network = this.network();
    return {
      v: 2,
      id: ulid(),
      device: config?.deviceName ?? (isDesktop ? 'desktop' : 'browser'),
      source: isDesktop ? 'player-desktop' : 'player-web',
      player: isDesktop ? 'Replay Player' : 'Replay Player (web)',
      start: new Date().toISOString(),
      end: null,
      msPlayed: 0,
      reasonStart: reason,
      reasonEnd: null,
      seeks: 0,
      offline: !network.online,
      shuffle: this.shuffleOn,
      deviceInfo: this.deviceInfo(),
      tzOffsetMin: -new Date().getTimezoneOffset(),
      startPositionMs: Math.max(0, Math.round(startPositionMs)),
      seekMs: { fwd: 0, back: 0 },
      context: item.context,
      queuePosition: this.index >= 0 ? this.index : undefined,
      repeat: this.repeat,
      network: this.networkType(network),
      output: this.castActive
        ? { type: 'cast' as const, name: this.castDeviceName || undefined }
        : isDesktop
          ? { ...(this.desktopOutput ?? { type: 'speaker' as const }) }
          : { type: 'speaker' as const },
      stallMs: 0,
      format: {
        codec: item.suffix,
        bitrateKbps: item.bitrateKbps,
        transcoded: item.transcoded === true,
      },
      foregroundMs: 0,
      screenOffMs: 0,
      lyricsMs: 0,
      speed: this.playbackSpeed,
      crossfadeMs: 0,
      track: {
        title: item.title,
        artist: item.artist,
        album: item.album,
        durationMs: item.durationMs,
        navidromeId: item.id,
        albumId: item.albumId,
        artistId: item.artistId,
        ...(item.artists?.length ? { artists: item.artists } : {}),
        trackNumber: item.trackNumber,
      },
      localFromDownload: fromDownload,
      localScrobbled: false,
      localSynced: false,
    };
  }

  private closePlay(reason: ReasonEnd, endAt?: Date): void {
    const play = this.currentPlay;
    if (!play) return;
    const end = endAt ?? new Date();
    play.end = end.toISOString();
    play.reasonEnd = reason;
    play.msPlayed = Math.round(this.msPlayed);
    const audioDuration = this.audio && Number.isFinite(this.audio.duration)
      ? Math.round(this.audio.duration * 1000)
      : 0;
    if (this.castActive) {
      play.endPositionMs =
        reason === 'trackdone'
          ? Math.max(play.track.durationMs || 0, Math.round(this.state.durationMs || 0))
          : Math.round(this.state.positionMs || 0);
    } else {
      play.endPositionMs =
        reason === 'trackdone'
          ? Math.max(play.track.durationMs || 0, audioDuration)
          : Math.round((this.audio?.currentTime || 0) * 1000);
    }
    play.speed = this.playbackSpeed;
    this.settleBuffering();
    play.stallMs = Math.round(play.stallMs ?? 0);
    play.localScrobbled = this.scrobbled;
    this.writeStored(
      this.readStored().filter((p) => p.id !== play.id).concat({ ...play }).slice(-MAX_STORED),
    );
    this.currentPlay = null;
    this.msPlayed = 0;
    this.scrobbled = false;
    this.notifyListeners('play', { ...play });
    this.scheduleSyncAfterClose();
  }

  private schedulePauseTimeout(): void {
    this.clearPauseTimer();
    this.pauseTimer = setTimeout(() => {
      if (this.state.playing) return;
      const play = this.currentPlay;
      if (!play) return;
      this.closePlay('pause-timeout', new Date(this.pausedAt || Date.now()));
      this.state.playing = false;
      this.emitState();
    }, 30 * 60 * 1000);
  }

  private clearPauseTimer(): void {
    if (this.pauseTimer) {
      clearTimeout(this.pauseTimer);
      this.pauseTimer = null;
    }
  }

  private maybeScrobble(): void {
    const config = this.config;
    const play = this.currentPlay;
    if (!config || !config.scrobble || !play || this.scrobbled) return;
    const durationMs = play.track.durationMs || this.state.durationMs;
    if (!durationMs) return;
    const byPercent = (durationMs * config.scrobblePercent) / 100;
    const byMax = (config.scrobbleMaxSeconds || 240) * 1000;
    const threshold = Math.max(30_000, Math.min(byPercent, byMax));
    if (this.msPlayed < threshold) return;
    this.scrobbled = true;
    if (!config.server) return;
    const time = Math.floor(new Date(play.start).getTime() / 1000);
    const url =
      `${config.server}/rest/scrobble.view?u=${encodeURIComponent(config.user)}` +
      `&t=${encodeURIComponent(config.token)}&s=${encodeURIComponent(config.salt)}` +
      `&v=1.16.1&c=replay-player&f=json&id=${encodeURIComponent(play.track.navidromeId)}` +
      `&submission=true&time=${time}`;
    fetch(url)
      .then((res) => {
        if (res.ok && play) play.localScrobbled = true;
      })
      .catch(() => {
        /* retried on the native side; in the browser there is no queue */
      });
  }

  /* ---------- queue ---------- */

  private startTrack(index: number, reason: ReasonStart, positionMs = 0, endReason: ReasonEnd = 'fwdbtn'): void {
    const item = this.queue[index];
    if (!item) return;
    if (this.currentPlay) this.closePlay(endReason);
    this.clearPauseTimer();
    this.index = index;
    this.reasonStart = reason;
    const local = this.desktop ? this.desktopPaths.get(item.id) : undefined;
    const source = local?.path || item.streamUrl;
    const fromDownload = Boolean(local?.path);
    this.state = {
      ...this.state,
      playing: false,
      buffering: true,
      index,
      current: item,
      positionMs,
      durationMs: item.durationMs,
      shuffle: this.shuffleOn,
      repeat: this.repeat,
      fromDownload,
      error: undefined,
    };
    this.emitState();
    const audio = this.getAudio();
    this.applyPlaybackRate(audio);
    this.settingSrc = true;
    this.msPlayed = 0;
    this.scrobbled = false;
    this.lastMediaTime = positionMs / 1000;
    audio.src = source;
    audio.currentTime = positionMs / 1000;
    this.bufferingStartedAt = 0;
    const play = this.newPlay(reason, item, positionMs, fromDownload);
    this.currentPlay = play;
    this.notifyListeners('play', { ...play });
    this.updateDesktopTitle(item);
    audio
      .play()
      .then(() => {
        this.settingSrc = false;
        this.state.playing = true;
        this.state.buffering = false;
        this.emitState();
        this.updateMediaSession();
        this.updatePositionState();
      })
      .catch(() => {
        this.settingSrc = false;
        this.state.playing = false;
        this.state.buffering = false;
        this.state.error = 'Playback was blocked — tap play.';
        this.emitState();
      });
    this.emitQueue();
  }

  private updateMediaSession(): void {
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const item = this.state.current;
    if (!item) return;
    const localCover = this.desktop ? this.desktopPaths.get(item.id)?.coverPath : undefined;
    const artwork = localCover || item.coverUrl;
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: item.title,
        artist: item.artist,
        album: item.album,
        artwork: artwork ? [{ src: artwork, sizes: '600x600' }] : [],
      });
    } catch {
      // ignore
    }
  }

  private setupMediaSessionHandlers(): void {
    if (this.mediaSessionReady) return;
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    this.mediaSessionReady = true;
    const session = navigator.mediaSession;
    const set = (action: MediaSessionAction, run: MediaSessionActionHandler): void => {
      try {
        session.setActionHandler(action, run);
      } catch {
        // unsupported action in this Chromium build
      }
    };
    set('play', () => this.runExternalAction('playpause', () => this.play()));
    set('pause', () => this.runExternalAction('playpause', () => this.pause()));
    set('previoustrack', () => this.runExternalAction('previous', () => this.previous()));
    set('nexttrack', () => this.runExternalAction('next', () => this.next()));
    set('seekto', (details) => {
      if (details.seekTime == null) return;
      void this.seekTo({ positionMs: Math.round(details.seekTime * 1000) });
    });
    set('seekbackward', (details) => {
      const offset = (details.seekOffset ?? 10) * 1000;
      void this.seekTo({ positionMs: Math.max(0, this.state.positionMs - offset) });
    });
    set('seekforward', (details) => {
      const offset = (details.seekOffset ?? 10) * 1000;
      void this.seekTo({ positionMs: this.state.positionMs + offset });
    });
    set('stop', () => this.runExternalAction('stop', () => this.desktopAction('stop')));
  }

  private updatePositionState(): void {
    if (!isDesktop) return;
    if (typeof navigator === 'undefined' || !('mediaSession' in navigator)) return;
    const durationMs = this.state.durationMs;
    if (!durationMs || durationMs <= 0) return;
    const duration = durationMs / 1000;
    const position = Math.max(0, Math.min(duration, this.state.positionMs / 1000));
    try {
      navigator.mediaSession.setPositionState({
        duration,
        playbackRate: this.audio?.playbackRate || this.playbackSpeed || 1,
        position,
      });
    } catch {
      // ignore
    }
  }

  private updateDesktopTitle(item: TrackItem | null): void {
    const d = this.desktop;
    if (!d) return;
    const title = item ? `${item.title} — ${item.artist} · Replay Player` : 'Replay Player';
    if (title === this.desktopTitle) return;
    this.desktopTitle = title;
    void d.setTitle(title).catch(() => undefined);
  }

  private emitState(): void {
    this.state.speed = this.playbackSpeed;
    this.state.sleep = {
      endsAtMs: this.sleepEndsAtMs,
      finishSong: this.sleepFinishSong,
      waitingForSongEnd: this.sleepWaitingForSongEnd,
    };
    this.state = { ...this.state };
    const key = [
      this.state.playing,
      this.state.current?.id ?? '',
      this.index,
      this.state.shuffle,
      this.state.repeat,
      this.state.speed,
    ].join('|');
    if (key !== this.sessionStateKey) {
      this.sessionStateKey = key;
      this.scheduleSessionPublish();
    }
    if (isDesktop && typeof navigator !== 'undefined' && 'mediaSession' in navigator) {
      try {
        navigator.mediaSession.playbackState = this.state.playing
          ? 'playing'
          : this.state.current
            ? 'paused'
            : 'none';
      } catch {
        // best effort
      }
    }
    this.notifyListeners('state', { ...this.state, sleep: { ...this.state.sleep } });
  }

  private emitQueue(): void {
    this.notifyListeners('queue', { items: [...this.queue], index: this.index });
    this.scheduleSessionSave();
    this.scheduleSessionPublish();
  }

  private emitNetwork(): void {
    this.notifyListeners('network', this.network());
  }

  private network(): NetworkState {
    const conn = (
      navigator as Navigator & { connection?: { type?: string; effectiveType?: string } }
    ).connection;
    const wifi = conn?.type ? conn.type === 'wifi' || conn.type === 'ethernet' : true;
    return { online: typeof navigator === 'undefined' ? true : navigator.onLine, wifi };
  }

  /** EVENTS.md `network`: wifi | cellular | ethernet | none at the start of the play. */
  private networkType(state: NetworkState): PlayEvent['network'] {
    if (!state.online) return 'none';
    const conn = (
      navigator as Navigator & { connection?: { type?: string } }
    ).connection;
    switch (conn?.type) {
      case 'cellular':
        return 'cellular';
      case 'ethernet':
        return 'ethernet';
      case 'wifi':
        return 'wifi';
      default:
        return state.wifi ? 'wifi' : 'cellular';
    }
  }

  /** Stable device id (once per profile) and the environment the play happened in. */
  private deviceInfo(): DeviceInfo {
    if (isDesktop) {
      return (
        this.desktopDevice ?? {
          id: 'desktop',
          kind: 'desktop',
          model: 'Desktop',
          os: 'Desktop',
          appVersion: 'desktop',
        }
      );
    }
    try {
      const raw = localStorage.getItem(REPLAY_DEVICE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as DeviceInfo;
        if (parsed?.id) return parsed;
      }
    } catch {
      // fall through and make a new one
    }
    const info: DeviceInfo = {
      id: ulid(),
      kind: 'phone',
      model: 'Browser',
      os: (typeof navigator !== 'undefined' && navigator.platform) || 'Web',
      appVersion: 'web',
    };
    try {
      localStorage.setItem(REPLAY_DEVICE_KEY, JSON.stringify(info));
    } catch {
      // best effort
    }
    return info;
  }

  /* ---------- playback speed ---------- */

  private applyPlaybackRate(audio: HTMLAudioElement): void {
    const legacy = audio as HTMLAudioElement & {
      mozPreservesPitch?: boolean;
      webkitPreservesPitch?: boolean;
    };
    audio.preservesPitch = true;
    legacy.mozPreservesPitch = true;
    legacy.webkitPreservesPitch = true;
    audio.playbackRate = this.playbackSpeed;
  }

  /* ---------- sleep timer ---------- */

  private scheduleSleepTimer(delayMs: number): void {
    if (this.sleepTimer) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = null;
    }
    if (this.sleepFadeStartTimer) {
      clearTimeout(this.sleepFadeStartTimer);
      this.sleepFadeStartTimer = null;
    }
    this.stopSleepFade(true);
    // With "finish the current song" the fade belongs to the last 10 s of the song, not the timer.
    if (!this.sleepFinishSong) {
      this.sleepFadeStartTimer = setTimeout(
        () => this.startSleepFade(delayMs),
        Math.max(0, delayMs - 10_000),
      );
    }
    this.sleepTimer = setTimeout(() => this.onSleepExpired(), Math.max(0, delayMs));
  }

  private clearSleepTimer(restoreVolume: boolean): void {
    if (this.sleepTimer) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = null;
    }
    if (this.sleepFadeStartTimer) {
      clearTimeout(this.sleepFadeStartTimer);
      this.sleepFadeStartTimer = null;
    }
    this.stopSleepFade(restoreVolume);
    this.sleepEndsAtMs = null;
    this.sleepFinishSong = false;
    this.sleepWaitingForSongEnd = false;
  }

  private startSleepFade(delayMs: number): void {
    if (this.castActive || !this.state.playing || !this.audio) return;
    this.cancelCrossfade();
    this.sleepFadeStartedAt = Date.now();
    this.sleepFadeDurationMs = Math.max(200, Math.min(10_000, delayMs || 10_000));
    this.sleepFadeDone = false;
    if (this.sleepFadeTimer) clearInterval(this.sleepFadeTimer);
    this.sleepFadeTimer = setInterval(() => {
      const audio = this.audio;
      if (!audio) {
        this.stopSleepFade(true);
        return;
      }
      const progress = Math.min(
        1,
        (Date.now() - this.sleepFadeStartedAt) / this.sleepFadeDurationMs,
      );
      audio.volume = Math.max(0, this.volume * (1 - progress));
      if (progress >= 1) {
        this.sleepFadeDone = true;
        if (this.sleepFadeTimer) {
          clearInterval(this.sleepFadeTimer);
          this.sleepFadeTimer = null;
        }
      }
    }, 100);
  }

  private stopSleepFade(restoreVolume: boolean): void {
    if (this.sleepFadeTimer) {
      clearInterval(this.sleepFadeTimer);
      this.sleepFadeTimer = null;
    }
    this.sleepFadeDone = false;
    if (restoreVolume && this.audio) this.audio.volume = this.volume;
  }

  private onSleepExpired(): void {
    this.sleepTimer = null;
    this.sleepFadeStartTimer = null;
    if (!this.state.playing) {
      this.stopSleepFade(true);
      this.sleepEndsAtMs = null;
      this.sleepFinishSong = false;
      this.emitState();
      return;
    }
    this.cancelCrossfade();
    if (this.sleepFinishSong) {
      this.stopSleepFade(true);
      this.sleepEndsAtMs = null;
      this.sleepWaitingForSongEnd = true;
      this.emitState();
      return;
    }
    this.sleepEndsAtMs = null;
    this.sleepFinishSong = false;
    // A sleep timer pause ends the record with "sleeptimer" at that moment (EVENTS.md v2).
    if (this.currentPlay) this.closePlay('sleeptimer');
    void this.pause().then(() => {
      this.stopSleepFade(true);
      this.emitState();
    });
  }

  /* ---------- web crossfade ---------- */

  private sameAlbum(a: TrackItem | undefined, b: TrackItem | undefined): boolean {
    if (!a || !b) return false;
    if (a.albumId && b.albumId) return a.albumId === b.albumId;
    return (
      a.album.trim().toLowerCase() === b.album.trim().toLowerCase() &&
      a.artist.trim().toLowerCase() === b.artist.trim().toLowerCase()
    );
  }

  private nextIndexForCrossfade(): number {
    if (this.repeat === 'one' || this.queue.length === 0) return -1;
    if (this.index + 1 < this.queue.length) return this.index + 1;
    if (this.repeat === 'all' && this.queue.length > 1) return 0;
    return -1;
  }

  private tickCrossfade(): void {
    // Crossfade is a local <audio> feature; a cast renderer starts the next relay URL itself.
    if (this.castActive) return;
    if (this.crossfadeActive) {
      const progress = Math.min(
        1,
        (Date.now() - this.crossfadeStartedAt) / this.crossfadeDurationMs,
      );
      if (this.audio) this.audio.volume = progress * this.volume;
      if (this.crossfadeTail) this.crossfadeTail.volume = Math.max(0, 1 - progress) * this.volume;
      if (progress >= 1) this.endCrossfade();
      return;
    }
    if (this.sleepWaitingForSongEnd) {
      // Fade the last 10 s of the song the sleep timer is waiting for.
      const audio = this.audio;
      if (this.state.playing && audio && !this.sleepFadeTimer && !this.sleepFadeDone) {
        const duration = audio.duration;
        if (Number.isFinite(duration) && duration > 0) {
          const remaining = (duration - audio.currentTime) * 1000;
          if (remaining > 0 && remaining <= 10_000) this.startSleepFade(remaining);
        }
      }
      return;
    }
    if (!this.state.playing || this.crossfadeSeconds <= 0 || this.sleepFadeTimer) return;
    const audio = this.audio;
    if (!audio || !Number.isFinite(audio.duration) || audio.duration <= 0) return;
    const rate = audio.playbackRate > 0 ? audio.playbackRate : 1;
    const remainingMs = (audio.duration - audio.currentTime) * 1000;
    const remainingWall = remainingMs / rate;
    const crossMs = this.crossfadeSeconds * 1000;
    if (remainingWall > crossMs || remainingMs <= 300) return;
    const nextIndex = this.nextIndexForCrossfade();
    if (nextIndex < 0) return;
    if (this.crossfadeSkipAlbums && this.sameAlbum(this.queue[this.index], this.queue[nextIndex])) {
      return;
    }
    this.startCrossfade(remainingWall, nextIndex);
  }

  private startCrossfade(remainingWallMs: number, nextIndex: number): void {
    const audio = this.audio;
    if (!audio) return;
    // The tail plays the rest of the outgoing track, so its record counts as played to the end.
    this.msPlayed += remainingWallMs;
    if (this.currentPlay) {
      this.currentPlay.crossfadeMs = Math.min(remainingWallMs, this.crossfadeSeconds * 1000);
    }
    const tail = new Audio();
    tail.crossOrigin = 'anonymous';
    tail.src = audio.src;
    this.applyPlaybackRate(tail);
    tail.volume = this.volume;
    try {
      tail.currentTime = audio.currentTime;
    } catch {
      // The seek lands on the metadata once it is ready.
    }
    this.crossfadeTail = tail;
    this.crossfadeStartedAt = Date.now();
    this.crossfadeDurationMs = Math.min(remainingWallMs, this.crossfadeSeconds * 1000);
    this.crossfadeActive = true;
    void tail.play().catch(() => undefined);
    this.startTrack(nextIndex, 'trackdone', 0, 'trackdone');
    if (this.audio) this.audio.volume = 0;
  }

  private endCrossfade(): void {
    if (this.crossfadeTail) {
      this.crossfadeTail.pause();
      this.crossfadeTail.removeAttribute('src');
      // Without load() Chromium keeps the media request (and one of its 6 connections per host)
      // open; enough leaked tails and every later request to the server queues behind them.
      this.crossfadeTail.load();
      this.crossfadeTail = null;
    }
    this.crossfadeActive = false;
    if (this.audio) this.audio.volume = this.volume;
  }

  private cancelCrossfade(): void {
    if (!this.crossfadeActive && !this.crossfadeTail) return;
    this.endCrossfade();
  }

  /* ---------- plugin API ---------- */

  async configure(config: PlayerConfig): Promise<void> {
    this.config = config;
    const speed = Number(config.playbackSpeed);
    this.playbackSpeed = Number.isFinite(speed) ? Math.max(0.5, Math.min(2, speed)) : 1;
    const volume = Number(config.volume);
    if (Number.isFinite(volume)) {
      this.volume = Math.max(0, Math.min(1, volume));
      if (this.audio) this.audio.volume = this.volume;
    }
    const castPort = Number(config.castRelayPort);
    this.castRelayPort = Number.isFinite(castPort)
      ? Math.max(0, Math.min(65535, Math.round(castPort)))
      : 0;
    const crossfade = Number(config.crossfadeSeconds);
    this.crossfadeSeconds = Number.isFinite(crossfade)
      ? Math.max(0, Math.min(12, crossfade))
      : 0;
    this.crossfadeSkipAlbums = config.crossfadeSkipAlbums !== false;
    if (this.audio) this.applyPlaybackRate(this.audio);
    this.emitNetwork();
    this.emitState();
    this.scheduleSessionPublish();
  }

  async setQueue(opts: {
    items: TrackItem[];
    startIndex: number;
    startPositionMs?: number;
    shuffle?: boolean;
    reason?: ReasonStart;
    context?: PlayContext;
  }): Promise<void> {
    this.cancelCrossfade();
    const items = this.stampContext([...opts.items], opts.context);
    if (items.length === 0) {
      await this.clearQueue();
      return;
    }
    this.baseQueue = [...items];
    this.shuffleOn = Boolean(opts.shuffle);
    let index = Math.max(0, Math.min(items.length - 1, opts.startIndex));
    if (this.shuffleOn && items.length > 1) {
      const start = items[Math.max(0, Math.min(items.length - 1, opts.startIndex))];
      const rest = items.filter((i) => i !== start);
      for (let i = rest.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [rest[i], rest[j]] = [rest[j], rest[i]];
      }
      this.queue = [start, ...rest];
      index = 0;
    } else {
      this.queue = items;
    }

    if (this.castActive && this.desktop && this.castDeviceId) {
      const d = this.desktop;
      const item = this.queue[index];
      const positionMs = Math.max(0, opts.startPositionMs ?? 0);
      this.index = index;
      this.state = {
        ...this.state,
        index,
        current: item,
        positionMs,
        durationMs: item.durationMs,
        playing: false,
        shuffle: this.shuffleOn,
        repeat: this.repeat,
        fromDownload: false,
        error: undefined,
      };
      if (this.currentPlay) this.closePlay('fwdbtn');
      this.castPendingStart = opts.reason ?? 'clickrow';
      this.castPendingEnd = 'fwdbtn';
      this.castForceAdopt = true;
      this.castLastPositionMs = positionMs;
      this.emitQueue();
      this.emitState();
      this.saveSession();
      const options: DesktopCastStartOptions = {
        deviceId: this.castDeviceId,
        items: this.castItems(),
        index,
        positionMs,
        repeat: this.repeat,
        relayPort: this.castRelayPort,
      };
      this.lastCastOptions = options;
      await d.castStart(options);
      return;
    }

    this.startTrack(index, opts.reason ?? 'clickrow', opts.startPositionMs ?? 0);
    this.emitQueue();
  }

  async play(): Promise<void> {
    this.cancelCrossfade();
    if (this.castActive) {
      try {
        await this.desktop?.castControl({ action: 'play' });
      } catch {
        // the status poll will reflect reality
      }
      return;
    }
    if (this.audio?.ended && this.queue.length) {
      this.startTrack(Math.max(0, this.index), 'appload');
      return;
    }
    if (!this.audio || !this.state.current) {
      if (this.queue.length) {
        this.startTrack(Math.max(0, this.index), 'appload', this.state.positionMs || 0);
      }
      return;
    }
    if (!this.currentPlay) {
      // resuming after a pause timeout: that play was closed, so a new record starts here
      this.currentPlay = this.newPlay(
        'unknown',
        this.state.current,
        this.state.positionMs || 0,
        this.state.fromDownload,
      );
      this.msPlayed = 0;
      this.scrobbled = false;
      this.notifyListeners('play', { ...this.currentPlay });
    }
    try {
      await this.audio.play();
    } catch {
      this.state.error = 'Playback was blocked — tap play.';
      this.emitState();
    }
  }

  async pause(): Promise<void> {
    this.cancelCrossfade();
    if (this.castActive) {
      try {
        await this.desktop?.castControl({ action: 'pause' });
      } catch {
        // the status poll will reflect reality
      }
      this.state.playing = false;
      this.saveSession();
      this.emitState();
      return;
    }
    this.audio?.pause();
    this.state.playing = false;
    this.saveSession();
    this.emitState();
  }

  async toggle(): Promise<void> {
    if (this.state.playing) await this.pause();
    else await this.play();
  }

  async next(): Promise<void> {
    this.cancelCrossfade();
    if (!this.queue.length) return;
    if (this.castActive) {
      this.castPendingStart = 'fwdbtn';
      this.castPendingEnd = 'fwdbtn';
      try {
        await this.desktop?.castControl({ action: 'next' });
      } catch {
        // the status poll will reflect reality
      }
      return;
    }
    if (this.index + 1 < this.queue.length) this.startTrack(this.index + 1, 'fwdbtn');
    else if (this.repeat === 'all') this.startTrack(0, 'fwdbtn');
    else {
      this.audio?.pause();
      this.closePlay('fwdbtn');
      this.state.playing = false;
      this.emitState();
    }
    this.emitQueue();
  }

  async previous(opts?: { force?: boolean }): Promise<void> {
    this.cancelCrossfade();
    if (!this.state.current) return;
    if ((!opts?.force && (this.state.positionMs || 0) > 3000) || this.index <= 0) {
      await this.seekTo({ positionMs: 0 });
      return;
    }
    if (this.castActive) {
      this.castPendingStart = 'backbtn';
      this.castPendingEnd = 'backbtn';
      try {
        await this.desktop?.castControl({ action: 'previous' });
      } catch {
        // the status poll will reflect reality
      }
      return;
    }
    this.startTrack(this.index - 1, 'backbtn', 0, 'backbtn');
    this.emitQueue();
  }

  async seekTo(opts: { positionMs: number }): Promise<void> {
    this.cancelCrossfade();
    if (this.castActive) {
      const position = Math.max(0, Math.round(opts.positionMs));
      const play = this.currentPlay;
      if (play) {
        play.seeks += 1;
        const seekMs = play.seekMs ?? (play.seekMs = { fwd: 0, back: 0 });
        const distance = Math.round(Math.abs(position - this.state.positionMs));
        if (position >= this.state.positionMs) seekMs.fwd += distance;
        else seekMs.back += distance;
      }
      this.state.positionMs = position;
      this.castLastPositionMs = position;
      this.emitState();
      this.updatePositionState();
      try {
        await this.desktop?.castControl({ action: 'seek', value: position });
      } catch {
        // the status poll will reflect reality
      }
      return;
    }
    if (!this.audio || !this.currentPlay) return;
    const seconds = Math.max(0, opts.positionMs / 1000);
    const from = this.audio.currentTime || 0;
    this.audio.currentTime = seconds;
    this.lastMediaTime = seconds;
    this.state.positionMs = opts.positionMs;
    const play = this.currentPlay;
    play.seeks += 1;
    const seekMs = play.seekMs ?? (play.seekMs = { fwd: 0, back: 0 });
    const distance = Math.round(Math.abs(seconds - from) * 1000);
    if (seconds >= from) seekMs.fwd += distance;
    else seekMs.back += distance;
    this.scheduleSessionSave();
    this.scheduleSessionPublish();
    this.emitState();
    this.updatePositionState();
  }

  async skipTo(opts: { index: number }): Promise<void> {
    this.cancelCrossfade();
    if (opts.index < 0 || opts.index >= this.queue.length) return;
    if (this.castActive) {
      this.castPendingStart = 'clickrow';
      this.castPendingEnd = 'fwdbtn';
      try {
        await this.desktop?.castControl({ action: 'skipTo', value: opts.index });
      } catch {
        // the status poll will reflect reality
      }
      return;
    }
    this.startTrack(opts.index, 'clickrow');
    this.emitQueue();
  }

  async addNext(opts: { items: TrackItem[]; context?: PlayContext }): Promise<void> {
    const items = this.stampContext(opts.items, opts.context);
    const at = this.index >= 0 ? this.index + 1 : this.queue.length;
    this.queue.splice(at, 0, ...items);
    this.baseQueue.push(...items);
    this.emitQueue();
  }

  async addToQueue(opts: { items: TrackItem[]; context?: PlayContext }): Promise<void> {
    const items = this.stampContext(opts.items, opts.context);
    this.queue.push(...items);
    this.baseQueue.push(...items);
    this.emitQueue();
  }

  /** Queue context, so every play in this queue knows what started it. */
  private stampContext(items: TrackItem[], context?: PlayContext): TrackItem[] {
    if (!context || items.some((item) => item.context)) {
      if (!context) return items;
      return items.map((item) => (item.context ? item : { ...item, context }));
    }
    return items.map((item) => ({ ...item, context }));
  }

  async removeAt(opts: { index: number }): Promise<void> {
    this.cancelCrossfade();
    if (opts.index < 0 || opts.index >= this.queue.length) return;
    const removingCurrent = opts.index === this.index;
    if (removingCurrent && this.castActive) {
      // The remote renderer cannot be handed a removed item; stop casting before the local fallback.
      await this.endCastSession();
      this.castDeviceId = '';
    }
    const wasPlaying = this.state.playing;
    if (removingCurrent) this.closePlay('endplay');
    const [removed] = this.queue.splice(opts.index, 1);
    const baseAt = this.baseQueue.indexOf(removed);
    if (baseAt >= 0) this.baseQueue.splice(baseAt, 1);
    if (opts.index < this.index) this.index -= 1;
    if (removingCurrent) {
      this.index = Math.min(opts.index, this.queue.length - 1);
      if (this.queue.length && this.index >= 0) {
        this.startTrack(this.index, 'clickrow');
      } else {
        this.index = -1;
        this.state = { ...this.state, current: null, playing: false, index: -1 };
        this.audio?.pause();
        this.emitState();
        this.updateDesktopTitle(null);
      }
    } else if (wasPlaying) {
      this.state.index = this.index;
      this.emitState();
    }
    this.emitQueue();
  }

  async move(opts: { from: number; to: number }): Promise<void> {
    const { from, to } = opts;
    if (from === to || from < 0 || to < 0 || from >= this.queue.length || to >= this.queue.length) {
      return;
    }
    const current = this.queue[this.index];
    const [item] = this.queue.splice(from, 1);
    this.queue.splice(to, 0, item);
    if (current) this.index = this.queue.indexOf(current);
    this.state.index = this.index;
    this.emitState();
    this.emitQueue();
  }

  async clearQueue(): Promise<void> {
    this.cancelCrossfade();
    if (this.castActive) {
      await this.endCastSession();
      this.castDeviceId = '';
    }
    this.audio?.pause();
    this.closePlay('endplay');
    this.queue = [];
    this.baseQueue = [];
    this.index = -1;
    this.state = { ...this.state, current: null, playing: false, index: -1, positionMs: 0, durationMs: 0 };
    this.emitState();
    this.emitQueue();
    this.updateDesktopTitle(null);
  }

  async setShuffle(opts: { enabled: boolean }): Promise<void> {
    const current = this.state.current;
    this.shuffleOn = opts.enabled;
    if (opts.enabled) {
      const shuffled = [...this.queue];
      for (let i = shuffled.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
      }
      this.queue = shuffled;
      if (current) this.index = this.queue.indexOf(current);
    } else {
      this.queue = [...this.baseQueue];
      if (current) this.index = this.queue.indexOf(current);
    }
    if (this.currentPlay) this.currentPlay.shuffle = opts.enabled;
    this.state.shuffle = opts.enabled;
    this.state.index = this.index;
    this.emitState();
    this.emitQueue();
  }

  async setRepeat(opts: { mode: RepeatMode }): Promise<void> {
    this.repeat = opts.mode;
    this.state.repeat = opts.mode;
    if (this.castActive) {
      try {
        await this.desktop?.castControl({ action: 'repeat', value: opts.mode });
      } catch {
        // the active session keeps its previous mode
      }
    }
    this.scheduleSessionSave();
    this.emitState();
  }

  async setSpeed(opts: { speed: number }): Promise<void> {
    const speed = Number(opts.speed);
    this.playbackSpeed = Number.isFinite(speed) ? Math.max(0.5, Math.min(2, speed)) : 1;
    if (this.audio) this.applyPlaybackRate(this.audio);
    if (this.crossfadeTail) this.applyPlaybackRate(this.crossfadeTail);
    this.emitState();
  }

  async setSleepTimer(opts: { minutes: number; finishSong: boolean }): Promise<void> {
    this.clearSleepTimer(true);
    const minutes = Number(opts.minutes);
    if (!Number.isFinite(minutes) || minutes <= 0) {
      this.emitState();
      return;
    }
    const clamped = Math.max(1, Math.min(180, Math.round(minutes)));
    this.sleepFinishSong = Boolean(opts.finishSong);
    this.sleepEndsAtMs = Date.now() + clamped * 60_000;
    this.scheduleSleepTimer(clamped * 60_000);
    this.emitState();
  }

  async extendSleepTimer(opts: { minutes: number }): Promise<void> {
    const minutes = Number(opts.minutes);
    const extra = Math.max(1, Math.min(180, Math.round(Number.isFinite(minutes) ? minutes : 5)));
    if (this.sleepWaitingForSongEnd) {
      this.sleepWaitingForSongEnd = false;
      this.sleepFinishSong = false;
      this.sleepEndsAtMs = Date.now() + extra * 60_000;
      this.scheduleSleepTimer(extra * 60_000);
    } else if (this.sleepEndsAtMs != null) {
      this.sleepEndsAtMs += extra * 60_000;
      this.scheduleSleepTimer(Math.max(0, this.sleepEndsAtMs - Date.now()));
    } else {
      this.sleepFinishSong = false;
      this.sleepEndsAtMs = Date.now() + extra * 60_000;
      this.scheduleSleepTimer(extra * 60_000);
    }
    this.emitState();
  }

  async cancelSleepTimer(): Promise<void> {
    this.clearSleepTimer(true);
    this.emitState();
  }

  async getState(): Promise<PlayerState> {
    if (this.desktopReady) await this.desktopReady;
    if (this.audio && !this.castActive) {
      this.state.positionMs = Math.round((this.audio.currentTime || 0) * 1000);
      if (!Number.isNaN(this.audio.duration) && this.audio.duration > 0) {
        this.state.durationMs = Math.round(this.audio.duration * 1000);
      }
    }
    this.state.speed = this.playbackSpeed;
    this.state.sleep = {
      endsAtMs: this.sleepEndsAtMs,
      finishSong: this.sleepFinishSong,
      waitingForSongEnd: this.sleepWaitingForSongEnd,
    };
    return { ...this.state, sleep: { ...this.state.sleep } };
  }

  async getQueue(): Promise<QueueState> {
    if (this.desktopReady) await this.desktopReady;
    return { items: [...this.queue], index: this.index };
  }

  /* ---------- casting (desktop relay; a plain browser shows an empty device list) ---------- */

  async startCastDiscovery(): Promise<void> {
    if (this.desktop) {
      await this.desktop.castDiscoverStart();
      return;
    }
    setTimeout(() => {
      this.notifyListeners('castDevices', { devices: [], scanning: false });
    }, 30);
  }

  async stopCastDiscovery(): Promise<void> {
    if (this.desktop) await this.desktop.castDiscoverStop();
  }

  async castTo(opts: { id: string }): Promise<void> {
    const d = this.desktop;
    if (!d) throw new Error('Casting is not available in this browser');
    if (!this.queue.length) throw new Error('Nothing to cast');
    const index = Math.max(0, Math.min(this.queue.length - 1, this.index));
    const item = this.queue[index];
    if (!item) throw new Error('Nothing to cast');
    const positionMs = this.audio
      ? Math.round((this.audio.currentTime || 0) * 1000)
      : Math.max(0, this.state.positionMs);

    const options: DesktopCastStartOptions = {
      deviceId: opts.id,
      items: this.castItems(),
      index,
      positionMs,
      repeat: this.repeat,
      relayPort: this.castRelayPort,
    };
    this.lastCastOptions = options;
    this.castDeviceId = opts.id;
    this.castPendingStart = 'clickrow';
    this.castPendingEnd = 'fwdbtn';
    this.castForceAdopt = false;
    this.castLastPositionMs = positionMs;

    const status = await d.castStart(options);
    this.applyCastReply(options, status);
  }

  /**
   * Retry the cast the firewall blocked, with the exact queue and position from last time. The
   * allowed port can be pinned so the relay binds to the port the new rule covers.
   */
  async retryCast(port?: number): Promise<void> {
    const d = this.desktop;
    const last = this.lastCastOptions;
    if (!d || !last) throw new Error('Nothing to cast');
    const options: DesktopCastStartOptions =
      Number.isInteger(port) && port >= 1024 && port <= 65535
        ? { ...last, relayPort: port }
        : last;
    this.lastCastOptions = options;
    const status = await d.castStart(options);
    this.applyCastReply(options, status);
  }

  /** Desktop (Linux): grant the relay port through the firewall; the caller retries the cast. */
  async castAllowFirewall(opts: {
    tool: 'ufw' | 'firewalld';
    port: number;
    subnet: string;
  }): Promise<{ ok: boolean; error?: string }> {
    const d = this.desktop;
    if (!d) throw new Error('Casting is not available in this browser');
    return d.castAllowFirewall(opts);
  }

  /** Apply a castStart reply. The 'cast-status' event usually lands first; this is the fallback. */
  private applyCastReply(options: DesktopCastStartOptions, status: DesktopCastStatus): void {
    const index = options.index;
    const item = this.queue[index];
    if (!item) return;
    const positionMs = options.positionMs;
    this.castDeviceId = options.deviceId;
    this.castActive = true;
    this.castDeviceName = status.deviceName || this.castDeviceName || 'Cast device';
    this.castType = status.type === 'chromecast' ? 'chromecast' : 'dlna';
    this.castVolume = Number.isFinite(status.volume) ? status.volume : this.castVolume;
    this.castPlaying = Boolean(status.playing);
    this.castEnded = Boolean(status.ended);
    this.audio?.pause();
    if (!this.currentPlay) {
      this.adoptCastTrack(index, 'clickrow', positionMs, 'fwdbtn');
    } else {
      this.currentPlay.output = { type: 'cast', name: this.castDeviceName || undefined };
    }
    this.castPendingStart = 'trackdone';
    this.castPendingEnd = 'trackdone';
    this.index = index;
    this.state = {
      ...this.state,
      index,
      current: item,
      positionMs: status.positionMs || positionMs,
      durationMs: status.durationMs || item.durationMs,
      playing: this.castPlaying,
      fromDownload: false,
      cast: {
        active: true,
        deviceName: this.castDeviceName,
        type: this.castType,
        volume: this.castVolume,
      },
    };
    this.updateDesktopTitle(item);
    this.updateMediaSession();
    this.emitQueue();
    this.emitState();
    this.updatePositionState();
    this.saveSession();
  }

  async stopCasting(): Promise<void> {
    const wasActive = this.castActive || Boolean(this.state.cast?.active);
    const positionMs = Math.max(0, Math.round(this.state.positionMs));
    await this.endCastSession();
    if (wasActive) await this.resumeLocalAt(positionMs);
    else this.emitState();
  }

  async setCastVolume(opts: { volume: number }): Promise<void> {
    const volume = Math.max(0, Math.min(100, Math.round(Number(opts.volume) || 0)));
    this.castVolume = volume;
    const current = this.state.cast;
    if (current) {
      this.state = { ...this.state, cast: { ...current, volume } };
      this.emitState();
    }
    if (!this.castActive || !this.desktop) return;
    try {
      await this.desktop.castControl({ action: 'volume', value: volume });
    } catch {
      // the receiver keeps its old volume; the next status corrects the slider
    }
  }

  /** Queue items in the shape the desktop relay expects. */
  private castItems(): DesktopCastItem[] {
    return this.queue.map((item) => {
      const contentType = castContentType(item);
      const suffix = castSuffix(item);
      return {
        id: item.id,
        title: item.title,
        artist: item.artist,
        album: item.album,
        durationMs: item.durationMs,
        streamUrl: item.streamUrl,
        transcodeUrl: castTranscodeUrl(item),
        ...(item.coverUrl ? { coverUrl: item.coverUrl } : {}),
        ...(contentType ? { contentType } : {}),
        ...(suffix ? { suffix } : {}),
      };
    });
  }

  /** Start the play record for a track the cast renderer moved to. */
  private adoptCastTrack(
    index: number,
    reasonStart: ReasonStart,
    positionMs: number,
    reasonEnd: ReasonEnd,
  ): void {
    const item = this.queue[index];
    if (!item) return;
    if (this.currentPlay) this.closePlay(reasonEnd);
    this.index = index;
    this.msPlayed = 0;
    this.scrobbled = false;
    this.state = {
      ...this.state,
      index,
      current: item,
      positionMs,
      durationMs: item.durationMs,
      fromDownload: false,
      error: undefined,
    };
    this.currentPlay = this.newPlay(reasonStart, item, positionMs, false);
    this.currentPlay.output = { type: 'cast', name: this.castDeviceName || undefined };
    this.notifyListeners('play', { ...this.currentPlay });
    this.updateDesktopTitle(item);
    this.updateMediaSession();
    this.emitQueue();
    this.scheduleSessionSave();
  }

  /** Main-process renderer status: the single source of position/playing while casting. */
  private applyCastStatus(status: DesktopCastStatus): void {
    if (!status || typeof status.active !== 'boolean') return;
    if (!status.active) {
      if (status.firewall) {
        // The dialog explains the firewall and retries the cast; a toast would double the message.
        this.notifyListeners('castFirewall', {
          ...status.firewall,
          deviceId: status.firewall.deviceId || this.castDeviceId || undefined,
          deviceName: status.deviceName || this.castDeviceName || undefined,
        });
      } else if (status.message) {
        this.notifyListeners('toast', { text: status.message });
      }
      if (this.castActive || this.state.cast) {
        this.castActive = false;
        this.castPlaying = false;
        this.castEnded = true;
        this.state = { ...this.state, cast: null, playing: false };
        this.emitState();
      }
      return;
    }

    const wasActive = this.castActive;
    const wasPlaying = this.castPlaying;
    this.castActive = true;
    this.castDeviceName = status.deviceName || this.castDeviceName || 'Cast device';
    this.castType = status.type === 'chromecast' ? 'chromecast' : 'dlna';
    if (Number.isFinite(status.volume)) {
      this.castVolume = Math.max(0, Math.min(100, Math.round(status.volume)));
    }
    const index = Number.isInteger(status.index)
      ? Math.max(0, Math.min(this.queue.length - 1, status.index))
      : Math.max(0, this.index);
    const item = this.queue[index];
    if (!item) return;
    const durationMs = Math.max(0, Math.round(status.durationMs || item.durationMs || 0));
    const positionMs = Math.max(0, Math.round(status.positionMs || 0));
    const playing = Boolean(status.playing);
    const ended = Boolean(status.ended);

    const cast = {
      active: true,
      deviceName: this.castDeviceName,
      type: this.castType,
      volume: this.castVolume,
    };
    this.castPlaying = playing;

    const currentId = this.currentPlay?.track.navidromeId;
    const endedRepeat = ended && this.castWasEnded && index === this.index;
    // Repeat-one restarts the same index; a user seek never moves this far backwards unannounced.
    const repeatRestart =
      !ended &&
      playing &&
      index === this.index &&
      durationMs > 0 &&
      this.castLastPositionMs >= durationMs - 3000 &&
      positionMs < 3000;
    const shouldAdopt =
      !endedRepeat &&
      (this.castForceAdopt ||
        !this.currentPlay ||
        index !== this.index ||
        currentId !== item.id ||
        repeatRestart);

    if (shouldAdopt) {
      const reasonStart = wasActive || this.castForceAdopt ? this.castPendingStart : 'clickrow';
      const reasonEnd = this.castPendingEnd;
      this.adoptCastTrack(index, reasonStart, positionMs, reasonEnd);
      this.castForceAdopt = false;
      this.castPendingStart = 'trackdone';
      this.castPendingEnd = 'trackdone';
    } else {
      this.castPendingStart = 'trackdone';
      this.castPendingEnd = 'trackdone';
      if (playing && wasPlaying) {
        // Position deltas between 1 s polls count as listening time; a seek jump does not.
        const delta = positionMs - this.castLastPositionMs;
        if (delta > 0 && delta < 2500) {
          this.msPlayed += delta;
          if (this.currentPlay) this.currentPlay.msPlayed = Math.round(this.msPlayed);
        }
      }
    }

    if (this.currentPlay) {
      this.currentPlay.output = { type: 'cast', name: this.castDeviceName || undefined };
      if (playing) this.notifyListeners('play', { ...this.currentPlay });
    }

    if (playing) this.clearPauseTimer();
    else if (wasPlaying) this.schedulePauseTimeout();

    this.index = index;
    this.state = {
      ...this.state,
      index,
      current: item,
      positionMs,
      durationMs,
      playing,
      fromDownload: false,
      cast,
    };
    this.castLastPositionMs = positionMs;

    if (this.sleepWaitingForSongEnd && !ended && durationMs > 0 && positionMs >= durationMs - 1000) {
      // "Finish the current song" while casting: pause here instead of letting the relay advance.
      this.sleepWaitingForSongEnd = false;
      this.sleepFinishSong = false;
      this.sleepEndsAtMs = null;
      if (this.currentPlay) this.closePlay('sleeptimer');
      this.state = { ...this.state, playing: false };
      this.castPlaying = false;
      void this.desktop?.castControl({ action: 'pause' }).catch(() => undefined);
    }

    if (ended) {
      if (!this.castWasEnded) {
        if (this.sleepWaitingForSongEnd) {
          this.sleepWaitingForSongEnd = false;
          this.sleepFinishSong = false;
          this.sleepEndsAtMs = null;
          if (this.currentPlay) this.closePlay('sleeptimer');
        } else if (this.currentPlay) {
          this.closePlay('trackdone');
        }
      }
      this.castWasEnded = true;
      this.state = { ...this.state, playing: false, positionMs: durationMs };
    } else {
      this.castWasEnded = false;
    }
    this.castEnded = ended;

    this.updateDesktopTitle(item);
    this.updateMediaSession();
    this.updatePositionState();
    this.emitState();
    if (playing) {
      this.saveTick += 1;
      if (this.saveTick >= 10) {
        this.saveTick = 0;
        this.saveSession();
      }
    }
  }

  private async endCastSession(): Promise<void> {
    if (this.desktop) {
      try {
        await this.desktop.castControl({ action: 'stop' });
      } catch {
        // already stopped or the device vanished
      }
    }
    this.castActive = false;
    this.castPlaying = false;
    this.castEnded = false;
    this.castWasEnded = false;
    this.castDeviceId = '';
    this.state = { ...this.state, cast: null };
  }

  /** Resume local audio at the position where the cast renderer stopped. */
  private async resumeLocalAt(positionMs: number): Promise<void> {
    const item = this.state.current ?? this.queue[this.index];
    if (!item) {
      this.emitState();
      return;
    }
    const local = this.desktopPaths.get(item.id);
    const source = local?.path || item.streamUrl;
    const audio = this.getAudio();
    this.cancelCrossfade();
    this.settingSrc = true;
    this.lastMediaTime = positionMs / 1000;
    this.state = {
      ...this.state,
      cast: null,
      playing: false,
      buffering: true,
      positionMs,
      durationMs: item.durationMs,
      current: item,
      index: this.index,
      fromDownload: Boolean(local?.path),
      error: undefined,
    };
    audio.src = source;
    audio.currentTime = positionMs / 1000;
    if (this.currentPlay) {
      this.currentPlay.output = { ...(this.desktopOutput ?? { type: 'speaker' as const }) };
      this.msPlayed = this.currentPlay.msPlayed ?? this.msPlayed;
    } else {
      this.currentPlay = this.newPlay('appload', item, positionMs, Boolean(local?.path));
      this.msPlayed = 0;
      this.notifyListeners('play', { ...this.currentPlay });
    }
    this.scrobbled = this.currentPlay?.localScrobbled ?? false;
    this.updateDesktopTitle(item);
    this.updateMediaSession();
    this.emitState();
    try {
      await audio.play();
      this.settingSrc = false;
      this.state = { ...this.state, playing: true, buffering: false };
      this.emitState();
      this.updatePositionState();
      this.saveSession();
    } catch {
      this.settingSrc = false;
      this.state = {
        ...this.state,
        playing: false,
        buffering: false,
        error: 'Playback was blocked — tap play.',
      };
      this.emitState();
    }
  }

  async getPlays(opts: {
    limit: number;
    beforeStart?: string;
    sinceStart?: string;
  }): Promise<{ plays: PlayEvent[] }> {
    if (this.desktopReady) await this.desktopReady;
    const all: PlayEvent[] = [];
    if (this.currentPlay) all.push({ ...this.currentPlay });
    all.push(...this.readStored());
    const filtered = all.filter((p) => {
      if (opts.beforeStart && !(p.start < opts.beforeStart)) return false;
      if (opts.sinceStart && !(p.start >= opts.sinceStart)) return false;
      return true;
    });
    filtered.sort((a, b) => (a.start < b.start ? 1 : a.start > b.start ? -1 : 0));
    return { plays: filtered.slice(0, Math.max(0, opts.limit)) };
  }

  async deletePlay(opts: { id: string }): Promise<void> {
    if (this.currentPlay?.id === opts.id) this.currentPlay = null;
    if (this.desktop) {
      const known = this.desktopRecords.some((play) => play.id === opts.id);
      this.desktopRecords = this.desktopRecords.filter((play) => play.id !== opts.id);
      if (known) {
        this.queueDesktopRecord(() =>
          this.desktop?.updateRecord(opts.id, { localDeleted: true }),
        );
      }
      return;
    }
    this.writeStored(this.readStored().filter((p) => p.id !== opts.id));
  }

  async clearPlays(): Promise<void> {
    if (this.desktop) {
      const ids = this.desktopRecords.map((play) => play.id);
      this.desktopRecords = [];
      for (const id of ids) {
        this.queueDesktopRecord(() => this.desktop?.updateRecord(id, { localDeleted: true }));
      }
      if (this.currentPlay) this.currentPlay = null;
      return;
    }
    this.writeStored([]);
    if (this.currentPlay) this.currentPlay = null;
  }

  async getScrobbleQueue(): Promise<{ pending: number }> {
    return { pending: 0 };
  }

  /* ---------- EVENTS.md v2 UI hooks ---------- */

  async setLyricsVisible(opts: { visible: boolean }): Promise<void> {
    this.lyricsVisible = opts.visible;
  }

  async noteRating(opts: { songId: string; starred?: boolean; rating?: number }): Promise<void> {
    const play = this.currentPlay;
    if (!play || play.track.navidromeId !== opts.songId) return;
    if (opts.starred !== undefined) play.starred = opts.starred;
    if (opts.rating !== undefined) play.rating = opts.rating;
    this.notifyListeners('play', { ...play });
  }

  private settleBuffering(): void {
    if (!this.bufferingStartedAt) return;
    const elapsed = Date.now() - this.bufferingStartedAt;
    this.bufferingStartedAt = 0;
    if (this.currentPlay) {
      this.currentPlay.stallMs = Math.round((this.currentPlay.stallMs ?? 0) + elapsed);
    }
  }

  /* ---------- Replay upload ---------- */

  private loadReplayConfig(): void {
    try {
      const raw = localStorage.getItem(REPLAY_CONFIG_KEY);
      if (!raw) return;
      const parsed = JSON.parse(raw) as Partial<WebReplayConfig>;
      this.replayConfig = {
        server: String(parsed.server ?? '').trim().replace(/\/+$/, ''),
        token: String(parsed.token ?? '').trim(),
        sendOutputNames: parsed.sendOutputNames !== false,
        sendModel: parsed.sendModel !== false,
        allowRemoteControl: parsed.allowRemoteControl !== false,
      };
    } catch {
      // keep defaults
    }
  }

  async setReplayConfig(opts: {
    server: string;
    token: string;
    sendOutputNames: boolean;
    sendModel: boolean;
    allowRemoteControl?: boolean;
  }): Promise<void> {
    this.replayConfig = {
      server: String(opts.server ?? '').trim().replace(/\/+$/, ''),
      token: String(opts.token ?? '').trim(),
      sendOutputNames: opts.sendOutputNames !== false,
      sendModel: opts.sendModel !== false,
      allowRemoteControl: opts.allowRemoteControl !== false,
    };
    if (this.desktop) {
      const d = this.desktop;
      const { server, sendOutputNames, sendModel, allowRemoteControl } = this.replayConfig;
      try {
        await d.kvSet(REPLAY_CONFIG_KEY, { server, sendOutputNames, sendModel, allowRemoteControl });
        await d.secretSet(REPLAY_TOKEN_SECRET, this.replayConfig.token);
      } catch {
        // best effort
      }
    } else {
      try {
        localStorage.setItem(REPLAY_CONFIG_KEY, JSON.stringify(this.replayConfig));
      } catch {
        // best effort
      }
    }
    this.emitSync();
    if (this.replayConfig.server && this.replayConfig.token) {
      void this.syncNow();
      this.restartSessionSync();
    } else {
      this.stopSessionSync();
    }
  }

  async getSyncStatus(): Promise<SyncStatus> {
    if (this.desktopReady) await this.desktopReady;
    const stored = this.readStored().filter((play) => play.end !== null);
    const waiting = stored.filter((play) => !play.localSynced && !play.localUploadError).length;
    const rejected = stored.filter((play) => Boolean(play.localUploadError)).length;
    return {
      lastSyncAt: this.lastSyncAt,
      waiting,
      rejected,
      lastError: this.lastSyncError,
    };
  }

  async syncNow(): Promise<SyncStatus> {
    if (this.syncPromise) return this.syncPromise;
    const promise = this.performSync().finally(() => {
      this.syncPromise = null;
    });
    this.syncPromise = promise;
    return promise;
  }

  async retryRejected(): Promise<SyncStatus> {
    const plays = this.readStored().map((play) => {
      if (!play.localUploadError) return play;
      const copy = { ...play };
      delete copy.localUploadError;
      return copy;
    });
    this.writeStored(plays);
    this.lastSyncError = null;
    return this.syncNow();
  }

  /* ---------- handoff / remote control ---------- */

  private async replayRequest(
    method: 'GET' | 'PUT' | 'POST' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<{ status: number; json: unknown }> {
    const config = this.replayConfig;
    if (!config.server || !config.token) throw new Error('Replay is not configured');
    if (this.desktop) {
      if (this.desktopReady) await this.desktopReady;
      return this.desktop!.replayRequest({
        server: config.server,
        token: config.token,
        method,
        path,
        body,
      });
    }
    const response = await fetch(`${config.server}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${config.token}`,
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    let json: unknown = null;
    try {
      json = await response.json();
    } catch {
      json = null;
    }
    return { status: response.status, json };
  }

  private sessionTrack(track: TrackItem): SessionTrack {
    return {
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      albumId: track.albumId,
      artistId: track.artistId,
      artists: track.artists?.length ? track.artists : undefined,
      trackNumber: track.trackNumber,
      durationMs: track.durationMs,
      coverArt: track.albumId || track.id,
      coverUrl: track.coverUrl,
      streamUrl: track.streamUrl,
      downloadUrl: track.downloadUrl,
      suffix: track.suffix,
      bitrateKbps: track.bitrateKbps,
      transcoded: track.transcoded,
      replayGainTrack: track.replayGainTrack,
      replayGainAlbum: track.replayGainAlbum,
      starred: track.starred,
      context: track.context,
    };
  }

  private sessionBody(): Record<string, unknown> {
    const current = this.state.current;
    const fallbackName = this.desktopDevice?.model || (isDesktop ? 'Replay Player' : 'Replay Player (web)');
    return {
      deviceName: (this.config?.deviceName || '').trim() || fallbackName,
      kind: this.desktopDevice?.kind ?? (isDesktop ? 'desktop' : 'other'),
      playing: this.state.playing,
      positionMs: this.state.positionMs,
      positionAt: Date.now(),
      shuffle: this.state.shuffle,
      repeat: this.state.repeat,
      speed: this.state.speed || this.playbackSpeed,
      index: this.index,
      current: current ? this.sessionTrack(current) : null,
      queue: this.queue.map((track) => this.sessionTrack(track)),
      context: current?.context ?? null,
    };
  }

  /** Queue/seek/track changes call this; bursts collapse into one PUT 2 s later. */
  private scheduleSessionPublish(): void {
    if (!this.replayConfig.server || !this.replayConfig.token) return;
    if (this.sessionPublishTimer) clearTimeout(this.sessionPublishTimer);
    this.sessionPublishTimer = setTimeout(() => {
      this.sessionPublishTimer = null;
      void this.publishSession();
    }, 2000);
  }

  private async publishSession(): Promise<void> {
    if (!this.replayConfig.server || !this.replayConfig.token) return;
    try {
      await this.replayRequest('PUT', '/api/sessions/me', this.sessionBody());
    } catch {
      // best effort; the next change or the 30 s ticker retries
    }
  }

  private restartSessionSync(): void {
    this.stopSessionSync();
    if (!this.replayConfig.server || !this.replayConfig.token) return;
    this.sessionTicker = setInterval(() => {
      if (this.state.playing) void this.publishSession();
    }, 30_000);
    this.scheduleSessionPublish();
    this.startCommandLoop();
  }

  private stopSessionSync(): void {
    if (this.sessionPublishTimer) {
      clearTimeout(this.sessionPublishTimer);
      this.sessionPublishTimer = null;
    }
    if (this.sessionTicker) {
      clearInterval(this.sessionTicker);
      this.sessionTicker = null;
    }
  }

  private startCommandLoop(): void {
    if (!this.replayConfig.server || !this.replayConfig.token) return;
    if (!this.replayConfig.allowRemoteControl) return;
    if (this.commandLoop) return;
    this.commandLoop = this.commandLoopRun().finally(() => {
      this.commandLoop = null;
      if (
        this.replayConfig.server &&
        this.replayConfig.token &&
        this.replayConfig.allowRemoteControl
      ) {
        this.startCommandLoop();
      }
    });
  }

  private sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
  }

  private async commandLoopRun(): Promise<void> {
    let backoff = 0;
    while (
      this.replayConfig.server &&
      this.replayConfig.token &&
      this.replayConfig.allowRemoteControl
    ) {
      try {
        const result = await this.replayRequest('GET', '/api/sessions/me/commands?wait=25');
        if (result.status === 401) {
          await this.sleep(15_000);
          continue;
        }
        if (result.status < 200 || result.status >= 300) {
          throw new Error(`Command poll failed (HTTP ${result.status})`);
        }
        backoff = 0;
        const commands = ((result.json as { commands?: RemoteCommand[] })?.commands ?? []);
        for (const command of commands) await this.runRemoteCommand(command);
      } catch {
        backoff = backoff ? Math.min(60_000, backoff * 2) : 5_000;
        await this.sleep(backoff);
      }
    }
  }

  private async runRemoteCommand(command: RemoteCommand): Promise<void> {
    switch (command.type) {
      case 'play':
        await this.play();
        break;
      case 'pause':
        await this.pause();
        break;
      case 'toggle':
        await this.toggle();
        break;
      case 'next':
        await this.next();
        break;
      case 'previous':
        await this.previous();
        break;
      case 'seek':
        await this.seekTo({ positionMs: command.positionMs });
        break;
      case 'takeover':
        await this.pause();
        this.notifyListeners('toast', {
          text: `Continued on ${command.byDeviceName || 'another device'}`,
        });
        break;
    }
  }

  async getWordLyrics(opts: { songId: string }): Promise<{ lyrics: unknown | null }> {
    if (!this.replayConfig.server || !this.replayConfig.token || !opts.songId) return { lyrics: null };
    try {
      const result = await this.replayRequest('GET', `/api/lyrics/${encodeURIComponent(opts.songId)}`);
      return { lyrics: result.status === 200 ? result.json : null };
    } catch {
      return { lyrics: null };
    }
  }

  async requestWordSync(opts: {
    songId: string;
    title: string;
    artist: string;
    album?: string;
  }): Promise<{ status: string }> {
    if (!this.replayConfig.server || !this.replayConfig.token) throw new Error('Replay is not configured');
    const result = await this.replayRequest('POST', '/api/lyrics/requests', {
      songId: opts.songId,
      title: opts.title,
      artist: opts.artist,
      album: opts.album,
    });
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`Could not request word sync (HTTP ${result.status})`);
    }
    const status = (result.json as { status?: unknown } | null)?.status;
    return { status: typeof status === 'string' ? status : 'queued' };
  }

  async getWordSyncRequests(): Promise<WordSyncOverview> {
    if (!this.replayConfig.server || !this.replayConfig.token) return { requests: [] };
    try {
      const result = await this.replayRequest('GET', '/api/lyrics/requests');
      if (result.status < 200 || result.status >= 300) return { requests: [] };
      const json = (result.json ?? {}) as Partial<WordSyncOverview>;
      return { ...json, requests: json.requests ?? [] };
    } catch {
      return { requests: [] };
    }
  }

  async getSessions(): Promise<{ sessions: RemoteSession[] }> {
    if (!this.replayConfig.server || !this.replayConfig.token) return { sessions: [] };
    const result = await this.replayRequest('GET', '/api/sessions');
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`Could not load devices (HTTP ${result.status})`);
    }
    return { sessions: (result.json as { sessions?: RemoteSession[] })?.sessions ?? [] };
  }

  async sendCommand(opts: { deviceId: string; command: RemoteCommand }): Promise<void> {
    const result = await this.replayRequest(
      'POST',
      `/api/sessions/${encodeURIComponent(opts.deviceId)}/commands`,
      opts.command,
    );
    if (result.status < 200 || result.status >= 300) {
      throw new Error(`Command failed (HTTP ${result.status})`);
    }
  }

  private toTrackItem(track: SessionTrack): TrackItem {
    return {
      id: track.id,
      title: track.title,
      artist: track.artist,
      album: track.album,
      albumId: track.albumId,
      artistId: track.artistId,
      artists: track.artists,
      trackNumber: track.trackNumber,
      durationMs: track.durationMs,
      coverUrl: track.coverUrl,
      streamUrl: track.streamUrl ?? '',
      downloadUrl: track.downloadUrl,
      suffix: track.suffix,
      bitrateKbps: track.bitrateKbps,
      transcoded: track.transcoded,
      replayGainTrack: track.replayGainTrack,
      replayGainAlbum: track.replayGainAlbum,
      starred: track.starred,
      context: track.context,
    };
  }

  async takeover(opts: { deviceId: string }): Promise<void> {
    const { sessions } = await this.getSessions();
    const session = sessions.find((entry) => entry.deviceId === opts.deviceId);
    if (!session) throw new Error('That device is no longer sharing a session');
    const queue = session.queue.length
      ? session.queue
      : session.current
        ? [session.current]
        : [];
    if (!queue.length) throw new Error('That session has no queue to continue');
    const items = queue.map((track) => this.toTrackItem(track));
    const index = Math.max(0, Math.min(items.length - 1, session.index));
    const duration = session.current?.durationMs ?? items[index].durationMs ?? 0;
    let position = session.positionMs;
    if (session.playing) position += Math.max(0, Date.now() - session.positionAt);
    if (duration > 0) position = Math.min(position, duration);
    await this.setQueue({
      items,
      startIndex: index,
      startPositionMs: Math.max(0, Math.round(position)),
      shuffle: session.shuffle,
      reason: 'remote',
      context: session.context,
    });
    if (session.repeat) await this.setRepeat({ mode: session.repeat });
    if (session.speed) await this.setSpeed({ speed: session.speed });
    try {
      await this.sendCommand({ deviceId: opts.deviceId, command: { type: 'takeover' } });
    } catch {
      // local playback already continues; the other device may have gone away
    }
  }

  async deleteSession(): Promise<void> {
    if (!this.replayConfig.server || !this.replayConfig.token) return;
    if (this.sessionPublishTimer) {
      clearTimeout(this.sessionPublishTimer);
      this.sessionPublishTimer = null;
    }
    try {
      await this.replayRequest('DELETE', '/api/sessions/me');
    } catch {
      // best effort
    }
  }

  /**
   * Browser/desktop fallback: there is nothing to install. Android returns the real check. The page
   * still shows the current version and a working Check button (QA exercises this).
   */
  async checkForUpdate(): Promise<AppUpdateCheck> {
    return {
      available: false,
      current: { versionCode: 0, versionName: '' },
      reason: 'web',
    };
  }

  async downloadUpdate(): Promise<{ state: string }> {
    throw new Error('App updates are only available in the Android app');
  }

  async installUpdate(): Promise<{ state: string }> {
    throw new Error('App updates are only available in the Android app');
  }

  private scheduleSyncAfterClose(): void {
    if (this.syncDebounce) clearTimeout(this.syncDebounce);
    this.syncDebounce = setTimeout(() => {
      this.syncDebounce = null;
      void this.syncNow();
    }, 30_000);
  }

  private emitSync(): void {
    const status = {
      lastSyncAt: this.lastSyncAt,
      waiting: this.readStored().filter(
        (play) => play.end !== null && !play.localSynced && !play.localUploadError,
      ).length,
      rejected: this.readStored().filter((play) => Boolean(play.localUploadError)).length,
      lastError: this.lastSyncError,
    };
    this.notifyListeners('sync', status);
  }

  private async performSync(): Promise<SyncStatus> {
    const config = this.replayConfig;
    if (!config.server || !config.token) return this.getSyncStatus();
    if (this.desktop) return this.performDesktopSync(config);
    try {
      // A 404 on /healthz just means "POST anyway" (EVENTS.md).
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 5000);
      try {
        const health = await fetch(`${config.server}/healthz`, {
          signal: controller.signal,
          headers: { Accept: 'application/json' },
        });
        if (health.status !== 404 && !health.ok) {
          throw new Error(`Health check failed (HTTP ${health.status})`);
        }
      } finally {
        clearTimeout(timer);
      }

      let stored = this.readStored();
      for (;;) {
        const batch = stored
          .filter((play) => play.end !== null && !play.localSynced && !play.localUploadError)
          .slice(0, 500);
        if (!batch.length) break;
        const response = await fetch(`${config.server}/api/events`, {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${config.token}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            sentAt: new Date().toISOString(),
            events: batch.map((play) => this.wireEvent(play, config)),
          }),
        });
        if (!response.ok) throw new Error(`Upload failed (HTTP ${response.status})`);
        const answer = (await response.json()) as {
          accepted?: number;
          duplicates?: number;
          rejected?: { id?: string; error?: string }[];
        };
        const rejected = new Map<string, string>();
        for (const item of answer.rejected ?? []) {
          if (item?.id) rejected.set(item.id, item.error || 'rejected');
        }
        const accepted = Number(answer.accepted) || 0;
        const duplicates = Number(answer.duplicates) || 0;
        if (accepted + duplicates + rejected.size < batch.length) {
          throw new Error('Replay did not account for the whole batch');
        }
        const synced = new Set(batch.map((play) => play.id).filter((id) => !rejected.has(id)));
        if (!synced.size && !rejected.size) {
          throw new Error('Replay did not report the batch');
        }
        stored = stored.map((play) => {
          if (synced.has(play.id)) {
            const copy = { ...play, localSynced: true };
            delete copy.localUploadError;
            return copy;
          }
          const error = rejected.get(play.id);
          if (error) return { ...play, localSynced: false, localUploadError: error };
          return play;
        });
        this.writeStored(stored);
      }
      this.lastSyncAt = new Date().toISOString();
      this.lastSyncError = null;
    } catch (error) {
      this.lastSyncError = error instanceof Error ? error.message : 'Replay sync failed';
    }
    this.emitSync();
    return this.getSyncStatus();
  }

  /** Desktop upload: main process POSTs, no CORS, token never leaves the shell. */
  private async performDesktopSync(config: WebReplayConfig): Promise<SyncStatus> {
    const d = this.desktop;
    if (!d) return this.getSyncStatus();
    if (this.desktopReady) await this.desktopReady;
    try {
      const health = await d.healthz(config.server);
      if (health.status !== 404 && !health.ok) {
        throw new Error(`Health check failed (HTTP ${health.status})`);
      }
      for (;;) {
        const batch = this.desktopRecords
          .filter((play) => play.end !== null && !play.localSynced && !play.localUploadError)
          .slice(0, 500);
        if (!batch.length) break;
        const result = await d.postEvents({
          server: config.server,
          token: config.token,
          body: {
            sentAt: new Date().toISOString(),
            events: batch.map((play) => this.wireEvent(play, config)),
          },
        });
        if (result.status < 200 || result.status >= 300) {
          throw new Error(`Upload failed (HTTP ${result.status})`);
        }
        const answer = (result.json ?? {}) as {
          accepted?: number;
          duplicates?: number;
          rejected?: { id?: string; error?: string }[];
        };
        const rejected = new Map<string, string>();
        for (const item of answer.rejected ?? []) {
          if (item?.id) rejected.set(item.id, item.error || 'rejected');
        }
        const accepted = Number(answer.accepted) || 0;
        const duplicates = Number(answer.duplicates) || 0;
        if (accepted + duplicates + rejected.size < batch.length) {
          throw new Error('Replay did not account for the whole batch');
        }
        const synced = new Set(batch.map((play) => play.id).filter((id) => !rejected.has(id)));
        if (!synced.size && !rejected.size) {
          throw new Error('Replay did not report the batch');
        }
        const syncedIds = [...synced];
        if (syncedIds.length) await d.markUploaded(syncedIds);
        this.desktopRecords = this.desktopRecords.map((play) => {
          if (synced.has(play.id)) {
            const copy = { ...play, localSynced: true };
            delete copy.localUploadError;
            return copy;
          }
          const error = rejected.get(play.id);
          if (error) {
            this.queueDesktopRecord(() =>
              d.updateRecord(play.id, { localSynced: false, localUploadError: error }),
            );
            return { ...play, localSynced: false, localUploadError: error };
          }
          return play;
        });
      }
      this.lastSyncAt = new Date().toISOString();
      this.lastSyncError = null;
    } catch (error) {
      this.lastSyncError = error instanceof Error ? error.message : 'Replay sync failed';
    }
    this.emitSync();
    return this.getSyncStatus();
  }

  /** One record in the EVENTS.md wire shape, with the hardware-name switches applied. */
  private wireEvent(play: PlayEvent, config: WebReplayConfig): Record<string, unknown> {
    const event = { ...play } as Record<string, unknown>;
    delete event.localFromDownload;
    delete event.localScrobbled;
    delete event.localSynced;
    delete event.localUploadError;
    delete event.localDeleted;
    if (!config.sendModel && event.deviceInfo) {
      const info = { ...(event.deviceInfo as DeviceInfo) };
      delete info.model;
      event.deviceInfo = info;
    }
    if (!config.sendOutputNames && event.output) {
      const output = { ...(event.output as NonNullable<PlayEvent['output']>) };
      delete output.name;
      event.output = output;
    }
    return event;
  }

  async download(opts: { items: TrackItem[]; group: DownloadGroup }): Promise<void> {
    if (this.desktop) return this.downloadDesktop(opts);
    for (const item of opts.items) {
      if (!item.id) continue;
      const existing = this.webDownloads.get(item.id);
      if (existing) {
        if (!existing.groups.some((g) => g.type === opts.group.type && g.id === opts.group.id)) {
          existing.groups = [...existing.groups, opts.group];
          this.emitDownload(existing);
        }
        if (existing.status === 'failed') {
          existing.status = 'queued';
          existing.bytes = 0;
          existing.totalBytes = 0;
          existing.error = undefined;
          this.emitDownload(existing);
          void this.runWebDownload(existing.item);
        }
        continue;
      }
      const track: DownloadedTrack = {
        id: item.id,
        status: 'queued',
        bytes: 0,
        totalBytes: 0,
        item,
        groups: [opts.group],
        addedAt: new Date().toISOString(),
      };
      this.webDownloads.set(item.id, track);
      this.emitDownload(track);
      void this.runWebDownload(item);
    }
  }

  /** Fetch one track, emitting the same 'downloads' progress events as the native manager. */
  private async runWebDownload(item: TrackItem): Promise<void> {
    const track = this.webDownloads.get(item.id);
    if (!track) return;
    const source = item.downloadUrl?.trim() || item.streamUrl;
    if (!source) {
      track.status = 'failed';
      track.error = 'no download URL';
      this.emitDownload(track);
      return;
    }
    const controller = new AbortController();
    this.webTransfers.set(item.id, controller);
    track.status = 'downloading';
    track.bytes = 0;
    track.totalBytes = 0;
    this.emitDownload(track);
    diagLog(`web download started id=${item.id} url=${stripQuery(source)}`);

    let lastEmit = 0;
    let received = 0;
    try {
      const res = await fetch(source, { signal: controller.signal });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const total = Number(res.headers.get('content-length') || 0);
      track.totalBytes = total;
      if (res.body) {
        const reader = res.body.getReader();
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          received += value.byteLength;
          const now = Date.now();
          if (now - lastEmit >= 250) {
            lastEmit = now;
            track.bytes = received;
            this.emitDownload(track);
          }
        }
      } else {
        const blob = await res.blob();
        received = blob.size;
      }
      if (!this.webDownloads.has(item.id)) return;
      track.status = 'done';
      track.bytes = received;
      track.totalBytes = Math.max(total, received);
      this.emitDownload(track);
      diagLog(`web download done id=${item.id} bytes=${received}`);
    } catch (err) {
      if (!this.webDownloads.has(item.id) || controller.signal.aborted) return;
      track.status = 'failed';
      track.error = err instanceof Error ? err.message : 'download failed';
      this.emitDownload(track);
      diagLog(`web download failed id=${item.id}: ${track.error}`);
    } finally {
      this.webTransfers.delete(item.id);
    }
  }

  /* ---------- desktop downloads ---------- */

  private applyDownloadGroup(track: DownloadedTrack, group: DownloadGroup): DownloadedTrack {
    if (track.groups.some((g) => g.type === group.type && g.id === group.id)) return track;
    return { ...track, groups: [...track.groups, group] };
  }

  private downloadTrackFromMeta(entry: DesktopDownloadedTrack): DownloadedTrack {
    const meta = (entry.meta ?? {}) as Record<string, unknown>;
    const groups = Array.isArray(meta.groups)
      ? (meta.groups as DownloadGroup[]).filter(
          (group) => group && typeof group.id === 'string' && typeof group.name === 'string',
        )
      : [];
    const item = { ...(meta as unknown as TrackItem) };
    delete (item as unknown as Record<string, unknown>).groups;
    const track: DownloadedTrack = {
      id: entry.id,
      status: 'done',
      bytes: entry.size || 0,
      totalBytes: entry.size || 0,
      item,
      groups: groups.length
        ? groups
        : [{ type: 'track', id: entry.id, name: item.title || entry.id }],
      addedAt: entry.addedAt || new Date().toISOString(),
      coverPath: entry.coverPath ?? undefined,
    };
    return track;
  }

  private async refreshDesktopDownloads(): Promise<DownloadedTrack[]> {
    const d = this.desktop;
    if (!d) return [];
    const entries = await d.listDownloads();
    const next = new Map<string, DownloadedTrack>();
    this.desktopPaths.clear();
    for (const entry of entries) {
      const track = this.downloadTrackFromMeta(entry);
      next.set(track.id, track);
      this.desktopPaths.set(track.id, {
        path: entry.path,
        coverPath: entry.coverPath ?? undefined,
      });
    }
    // Keep queued/downloading rows that the index does not have yet.
    for (const track of this.desktopDownloads.values()) {
      if (track.status !== 'done' && !next.has(track.id)) next.set(track.id, track);
    }
    this.desktopDownloads = next;
    return [...next.values()];
  }

  private async downloadDesktop(opts: { items: TrackItem[]; group: DownloadGroup }): Promise<void> {
    const d = this.desktop;
    if (!d) return;
    let usage: { usedBytes: number; freeBytes: number | null } | null = null;
    if (this.downloadSettings.limitBytes > 0) {
      try {
        usage = await d.downloadUsage();
      } catch {
        usage = null;
      }
    }
    const limitReached = Boolean(
      usage && this.downloadSettings.limitBytes > 0 && usage.usedBytes >= this.downloadSettings.limitBytes,
    );
    for (const item of opts.items) {
      if (!item.id) continue;
      const existing = this.desktopDownloads.get(item.id);
      if (existing) {
        const merged = this.applyDownloadGroup(existing, opts.group);
        if (existing.status === 'failed') {
          const requeued: DownloadedTrack = {
            ...merged,
            status: 'queued',
            bytes: 0,
            totalBytes: 0,
            error: undefined,
          };
          this.desktopDownloads.set(item.id, requeued);
          this.emitDownload(requeued);
          await this.requestDesktopDownload(requeued);
        } else {
          this.desktopDownloads.set(item.id, merged);
          if (merged !== existing) this.emitDownload(merged);
        }
        continue;
      }
      if (limitReached) {
        const failed: DownloadedTrack = {
          id: item.id,
          status: 'failed',
          bytes: 0,
          totalBytes: 0,
          item,
          groups: [opts.group],
          addedAt: new Date().toISOString(),
          error: 'storage limit reached',
        };
        this.desktopDownloads.set(item.id, failed);
        this.emitDownload(failed);
        continue;
      }
      const queued: DownloadedTrack = {
        id: item.id,
        status: 'queued',
        bytes: 0,
        totalBytes: 0,
        item,
        groups: [opts.group],
        addedAt: new Date().toISOString(),
      };
      this.desktopDownloads.set(item.id, queued);
      this.emitDownload(queued);
      await this.requestDesktopDownload(queued);
    }
  }

  private async requestDesktopDownload(track: DownloadedTrack): Promise<void> {
    const d = this.desktop;
    if (!d) return;
    const item = track.item;
    const source = item.downloadUrl?.trim() || item.streamUrl;
    const cover = item.coverUrl && /^https?:/i.test(item.coverUrl) ? item.coverUrl : undefined;
    try {
      await d.download({
        id: item.id,
        url: source,
        ext: item.suffix,
        coverUrl: cover,
        meta: { ...item, groups: track.groups },
      });
      diagLog(`desktop download queued id=${item.id} url=${stripQuery(source)}`);
    } catch (err) {
      const failed: DownloadedTrack = {
        ...track,
        status: 'failed',
        error: err instanceof Error ? err.message : 'download failed',
      };
      this.desktopDownloads.set(item.id, failed);
      this.emitDownload(failed);
    }
  }

  private handleDesktopDownloadProgress(progress: {
    id: string;
    bytes: number;
    total: number;
    state: string;
    error?: string;
    path?: string;
    coverPath?: string;
    size?: number;
  }): void {
    const existing = this.desktopDownloads.get(progress.id);
    if (progress.state === 'done') {
      if (progress.path) {
        this.desktopPaths.set(progress.id, {
          path: progress.path,
          coverPath: progress.coverPath ?? this.desktopPaths.get(progress.id)?.coverPath,
        });
      }
      const track = existing
        ? {
            ...existing,
            status: 'done' as const,
            bytes: progress.size ?? progress.total ?? existing.bytes,
            totalBytes: progress.size ?? progress.total ?? existing.totalBytes,
          }
        : undefined;
      if (track) {
        this.desktopDownloads.set(progress.id, track);
        this.emitDownload(track);
      }
      void this.refreshDesktopDownloads()
        .then((tracks) => {
          const found = tracks.find((entry) => entry.id === progress.id);
          if (found) this.emitDownload(found);
        })
        .catch(() => undefined);
      return;
    }
    if (progress.state === 'deleted') {
      this.desktopDownloads.delete(progress.id);
      this.desktopPaths.delete(progress.id);
      return;
    }
    if (!existing) return;
    if (progress.state === 'queued' || progress.state === 'downloading') {
      const track: DownloadedTrack = {
        ...existing,
        status: progress.state,
        bytes: progress.bytes,
        totalBytes: progress.total,
      };
      this.desktopDownloads.set(progress.id, track);
      this.emitDownload(track);
      return;
    }
    if (progress.state === 'error' || progress.state === 'cancelled') {
      const track: DownloadedTrack = {
        ...existing,
        status: 'failed',
        error: progress.error || (progress.state === 'cancelled' ? 'cancelled' : 'download failed'),
      };
      this.desktopDownloads.set(progress.id, track);
      this.emitDownload(track);
    }
  }

  private emitDownload(track: DownloadedTrack): void {
    this.notifyListeners('downloads', {
      track: {
        ...track,
        groups: track.groups.map((g) => ({ ...g })),
      },
    });
  }

  async getDownloads(): Promise<{
    tracks: DownloadedTrack[];
    usedBytes: number;
    freeBytes: number;
  }> {
    if (this.desktopReady) await this.desktopReady;
    if (this.desktop) {
      const d = this.desktop;
      if (!d) return { tracks: [], usedBytes: 0, freeBytes: 0 };
      let tracks: DownloadedTrack[] = [];
      let usedBytes = 0;
      let freeBytes = 0;
      try {
        tracks = await this.refreshDesktopDownloads();
      } catch {
        tracks = [...this.desktopDownloads.values()];
      }
      try {
        const usage = await d.downloadUsage();
        usedBytes = usage.usedBytes;
        freeBytes = usage.freeBytes ?? 0;
      } catch {
        usedBytes = tracks
          .filter((track) => track.status === 'done')
          .reduce((sum, track) => sum + (track.bytes || 0), 0);
      }
      tracks.sort((a, b) => (a.addedAt < b.addedAt ? -1 : a.addedAt > b.addedAt ? 1 : 0));
      return { tracks, usedBytes, freeBytes };
    }
    const tracks = [...this.webDownloads.values()].sort((a, b) =>
      a.addedAt < b.addedAt ? -1 : a.addedAt > b.addedAt ? 1 : 0,
    );
    const usedBytes = tracks
      .filter((t) => t.status === 'done')
      .reduce((sum, t) => sum + (t.bytes || 0), 0);
    return { tracks, usedBytes, freeBytes: 0 };
  }

  async deleteDownloads(opts: { ids: string[] }): Promise<void> {
    const d = this.desktop;
    if (d) {
      await d.deleteDownloads(opts.ids);
      for (const id of opts.ids) {
        this.desktopDownloads.delete(id);
        this.desktopPaths.delete(id);
      }
      return;
    }
    for (const id of opts.ids) {
      this.webTransfers.get(id)?.abort();
      this.webTransfers.delete(id);
      this.webDownloads.delete(id);
    }
  }

  async deleteAllDownloads(): Promise<void> {
    const d = this.desktop;
    if (d) {
      const tracks = await d.listDownloads();
      if (tracks.length) await d.deleteDownloads(tracks.map((track) => track.id));
      this.desktopDownloads.clear();
      this.desktopPaths.clear();
      return;
    }
    for (const controller of this.webTransfers.values()) controller.abort();
    this.webTransfers.clear();
    this.webDownloads.clear();
  }

  async setDownloadSettings(settings: DownloadSettings): Promise<void> {
    this.downloadSettings = settings;
  }

  async getDownloadSettings(): Promise<DownloadSettings> {
    return this.downloadSettings;
  }

  async getNetwork(): Promise<NetworkState> {
    return this.network();
  }

  async getImageColors(): Promise<{ colors: string[] }> {
    return { colors: [] };
  }

  async getDiagnostics(): Promise<{ lines: string[] }> {
    return { lines: diagLines() };
  }

  async clearDiagnostics(): Promise<void> {
    clearDiagLines();
  }

  async getEnergyStats(): Promise<EnergyReport> {
    const today = cloneEnergy(this.energyToday);
    return {
      today,
      days: [cloneEnergy(today)],
      session: { ...cloneEnergy(today), date: '', sinceMs: this.energyStartedAt },
      sinceMs: today.sinceMs,
    };
  }

  async resetEnergyStats(): Promise<void> {
    this.energyToday = emptyEnergy(todayKey(), this.energyStartedAt);
  }

  async reportEnergy(deltas: EnergyJsDelta): Promise<void> {
    const t = this.energyToday;
    t.dotFrames += Math.max(0, deltas.dotFrames || 0);
    t.dotAnimMs += Math.max(0, deltas.dotAnimMs || 0);
    t.dotSettledMs += Math.max(0, deltas.dotSettledMs || 0);
    t.lyricsMs += Math.max(0, deltas.lyricsMs || 0);
    t.lyricsTicks += Math.max(0, deltas.lyricsTicks || 0);
  }

  async setVisualizer(opts: { enabled: boolean }): Promise<void> {
    this.visualizer = opts.enabled;
    if (opts.enabled) {
      this.ensureAnalyser();
      if (this.audioCtx?.state === 'suspended') void this.audioCtx.resume().catch(() => undefined);
      this.startLevels();
    } else {
      this.stopLevels();
    }
  }

  async addListener(
    event: 'levels',
    fn: (levels: AudioLevels) => void,
  ): Promise<PluginListenerHandle>;
  async addListener(
    event: 'state',
    fn: (s: PlayerState) => void,
  ): Promise<PluginListenerHandle>;
  async addListener(
    event: 'queue',
    fn: (q: QueueState) => void,
  ): Promise<PluginListenerHandle>;
  async addListener(
    event: 'play',
    fn: (p: PlayEvent) => void,
  ): Promise<PluginListenerHandle>;
  async addListener(
    event: 'downloads',
    fn: (d: { track: DownloadedTrack }) => void,
  ): Promise<PluginListenerHandle>;
  async addListener(
    event: 'network',
    fn: (n: NetworkState) => void,
  ): Promise<PluginListenerHandle>;
  async addListener(
    event: 'sync',
    fn: (s: SyncStatus) => void,
  ): Promise<PluginListenerHandle>;
  async addListener(
    event: 'update',
    fn: (u: AppUpdateProgress) => void,
  ): Promise<PluginListenerHandle>;
  async addListener(
    event: 'toast',
    fn: (t: { text: string }) => void,
  ): Promise<PluginListenerHandle>;
  async addListener(
    event: 'castDevices',
    fn: (d: { devices: CastDevice[]; scanning: boolean }) => void,
  ): Promise<PluginListenerHandle>;
  async addListener(
    event: string,
    fn: (data: never) => void,
  ): Promise<PluginListenerHandle> {
    return super.addListener(event, fn as (err: unknown, ...args: unknown[]) => void);
  }
}
