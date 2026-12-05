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
import type {
  AudioLevels,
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
  TrackItem,
} from './player';

const STORE_KEY = 'rp.web.plays.v1';
const SESSION_KEY = 'rp.web.session.v1';
const REPLAY_CONFIG_KEY = 'rp.web.replay.v1';
const REPLAY_DEVICE_KEY = 'rp.web.device.v1';
const MAX_STORED = 5000;
const ULID_CHARS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

interface WebReplayConfig {
  server: string;
  token: string;
  sendOutputNames: boolean;
  sendModel: boolean;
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
  };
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
  };
  private lastSyncAt: string | null = null;
  private lastSyncError: string | null = null;
  private syncPromise: Promise<SyncStatus> | null = null;
  private syncDebounce: ReturnType<typeof setTimeout> | null = null;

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

  /* Browser energy meter: what the native side would attribute, minus anything OS-level. */
  private readonly energyStartedAt = Date.now();
  private energyToday: EnergyStats = emptyEnergy(todayKey(), this.energyStartedAt);

  /* Visualizer: an AnalyserNode on the <audio> element when possible, a gentle synthetic signal
     otherwise, so `npm run dev` shows the audio-reactive dots without a native bridge. */
  private visualizer = false;
  private levelsTimer: ReturnType<typeof setInterval> | null = null;
  private audioCtx: AudioContext | null = null;
  private analyser: AnalyserNode | null = null;
  private analyserTried = false;
  private timeData: Uint8Array<ArrayBuffer> | null = null;
  private freqData: Uint8Array<ArrayBuffer> | null = null;
  private silentEmitted = false;
  private lastBeatAt = 0;
  private synthPhase = 0;
  private lastSynthAt = 0;

  constructor() {
    super();
    this.loadReplayConfig();
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => {
        this.saveSession();
        if (this.currentPlay) this.closePlay('appclose');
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
      this.restoreSession();
      if (this.replayConfig.server) void this.syncNow();
    }
  }

  /* ---------- audio ---------- */

  private getAudio(): HTMLAudioElement {
    if (!this.audio) {
      const audio = new Audio();
      audio.preload = 'auto';
      audio.volume = 1;
      this.applyPlaybackRate(audio);
      audio.addEventListener('timeupdate', () => this.onTimeUpdate());
      audio.addEventListener('play', () => {
        this.state.playing = true;
        this.pausedAt = 0;
        this.clearPauseTimer();
        this.scrobbled = this.currentPlay?.localScrobbled ?? false;
        this.ensureAnalyser();
        this.emitState();
      });
      audio.addEventListener('pause', () => {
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
    if (!Ctor || !this.audio) return;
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
      const source = ctx.createMediaElementSource(this.audio);
      source.connect(analyser);
      analyser.connect(ctx.destination);
      this.audioCtx = ctx;
      this.analyser = analyser;
      this.timeData = new Uint8Array(analyser.fftSize);
      this.freqData = new Uint8Array(analyser.frequencyBinCount);
    } catch {
      // Some browsers refuse a media source; the synthetic fallback keeps the dots moving.
      this.analyser = null;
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
        bands.push(Math.min(1, (count ? total / count : 0) / 190));
      }
      const bass = (bands[0] + bands[1]) / 2;
      const now = performance.now();
      const beat = bass > 0.48 && now - this.lastBeatAt > 240;
      if (beat) this.lastBeatAt = now;
      this.notifyListeners('levels', { rms, peak, bands, beat });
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
    this.notifyListeners('levels', { rms, peak: Math.min(1, rms * 1.35), bands, beat });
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
    if (!audio || !play) return;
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
      // the closest equivalent and is what background playback looks like on the web.
      const visible = typeof document === 'undefined' || document.visibilityState === 'visible';
      if (visible) play.foregroundMs = Math.round((play.foregroundMs ?? 0) + realMs);
      else play.screenOffMs = Math.round((play.screenOffMs ?? 0) + realMs);
      if (this.lyricsVisible) play.lyricsMs = Math.round((play.lyricsMs ?? 0) + realMs);
    }
    this.state.positionMs = Math.round(t * 1000);
    if (!Number.isNaN(audio.duration) && audio.duration > 0) {
      this.state.durationMs = Math.round(audio.duration * 1000);
    }
    this.maybeScrobble();
  }

  private tick(): void {
    const audio = this.audio;
    if (!audio) return;
    if (this.currentPlay && this.state.playing) {
      this.currentPlay.msPlayed = Math.round(this.msPlayed);
      this.notifyListeners('play', { ...this.currentPlay });
    }
    this.state.positionMs = Math.round((audio.currentTime || 0) * 1000);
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
    }
  }

  /* ---------- tracking ---------- */

  private readStored(): PlayEvent[] {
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
    try {
      localStorage.setItem(STORE_KEY, JSON.stringify(plays.slice(-MAX_STORED)));
    } catch {
      // best effort
    }
  }

  /* ---------- session (resume after a reload) ---------- */

  private restoreSession(): void {
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as StoredSession;
      if (!Array.isArray(saved.items) || saved.items.length === 0) return;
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
    } catch {
      // best effort
    }
  }

  private saveSession(): void {
    try {
      if (!this.queue.length) {
        localStorage.removeItem(SESSION_KEY);
        return;
      }
      const session: StoredSession = {
        items: this.queue,
        baseItems: this.baseQueue,
        index: this.index,
        positionMs: this.audio
          ? Math.round((this.audio.currentTime || 0) * 1000)
          : this.state.positionMs,
        shuffle: this.shuffleOn,
        repeat: this.repeat,
      };
      localStorage.setItem(SESSION_KEY, JSON.stringify(session));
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

  private newPlay(reason: ReasonStart, item: TrackItem, startPositionMs = 0): PlayEvent {
    const config = this.config;
    const network = this.network();
    return {
      v: 2,
      id: ulid(),
      device: config?.deviceName ?? 'browser',
      source: 'player-web',
      player: 'Replay Player (web)',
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
      output: { type: 'speaker' },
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
        trackNumber: item.trackNumber,
      },
      localFromDownload: false,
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
    play.endPositionMs =
      reason === 'trackdone'
        ? Math.max(play.track.durationMs || 0, audioDuration)
        : Math.round((this.audio?.currentTime || 0) * 1000);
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
      fromDownload: false,
      error: undefined,
    };
    this.emitState();
    const audio = this.getAudio();
    this.applyPlaybackRate(audio);
    this.settingSrc = true;
    this.msPlayed = 0;
    this.scrobbled = false;
    this.lastMediaTime = positionMs / 1000;
    audio.src = item.streamUrl;
    audio.currentTime = positionMs / 1000;
    this.bufferingStartedAt = 0;
    const play = this.newPlay(reason, item, positionMs);
    this.currentPlay = play;
    this.notifyListeners('play', { ...play });
    audio
      .play()
      .then(() => {
        this.settingSrc = false;
        this.state.playing = true;
        this.state.buffering = false;
        this.emitState();
        this.updateMediaSession();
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
    try {
      navigator.mediaSession.metadata = new MediaMetadata({
        title: item.title,
        artist: item.artist,
        album: item.album,
        artwork: item.coverUrl ? [{ src: item.coverUrl, sizes: '600x600' }] : [],
      });
    } catch {
      // ignore
    }
  }

  private emitState(): void {
    this.state.speed = this.playbackSpeed;
    this.state.sleep = {
      endsAtMs: this.sleepEndsAtMs,
      finishSong: this.sleepFinishSong,
      waitingForSongEnd: this.sleepWaitingForSongEnd,
    };
    this.state = { ...this.state };
    this.notifyListeners('state', { ...this.state, sleep: { ...this.state.sleep } });
  }

  private emitQueue(): void {
    this.notifyListeners('queue', { items: [...this.queue], index: this.index });
    this.scheduleSessionSave();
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

  /** Stable device id (once per browser profile) and the environment the play happened in. */
  private deviceInfo(): DeviceInfo {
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
    if (!this.state.playing || !this.audio) return;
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
      audio.volume = Math.max(0, 1 - progress);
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
    if (restoreVolume && this.audio) this.audio.volume = 1;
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
    if (this.crossfadeActive) {
      const progress = Math.min(
        1,
        (Date.now() - this.crossfadeStartedAt) / this.crossfadeDurationMs,
      );
      if (this.audio) this.audio.volume = progress;
      if (this.crossfadeTail) this.crossfadeTail.volume = Math.max(0, 1 - progress);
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
    const tail = new Audio(audio.src);
    this.applyPlaybackRate(tail);
    tail.volume = 1;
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
      this.crossfadeTail = null;
    }
    this.crossfadeActive = false;
    if (this.audio) this.audio.volume = 1;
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
    const crossfade = Number(config.crossfadeSeconds);
    this.crossfadeSeconds = Number.isFinite(crossfade)
      ? Math.max(0, Math.min(12, crossfade))
      : 0;
    this.crossfadeSkipAlbums = config.crossfadeSkipAlbums !== false;
    if (this.audio) this.applyPlaybackRate(this.audio);
    this.emitNetwork();
    this.emitState();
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
    if (this.shuffleOn && items.length > 1) {
      const start = items[Math.max(0, Math.min(items.length - 1, opts.startIndex))];
      const rest = items.filter((i) => i !== start);
      for (let i = rest.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1));
        [rest[i], rest[j]] = [rest[j], rest[i]];
      }
      this.queue = [start, ...rest];
      this.startTrack(0, opts.reason ?? 'clickrow', opts.startPositionMs ?? 0);
    } else {
      this.queue = items;
      const index = Math.max(0, Math.min(items.length - 1, opts.startIndex));
      this.startTrack(index, opts.reason ?? 'clickrow', opts.startPositionMs ?? 0);
    }
    this.emitQueue();
  }

  async play(): Promise<void> {
    this.cancelCrossfade();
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

  async previous(): Promise<void> {
    this.cancelCrossfade();
    if (!this.state.current) return;
    if ((this.state.positionMs || 0) > 3000 || this.index <= 0) {
      await this.seekTo({ positionMs: 0 });
      return;
    }
    this.startTrack(this.index - 1, 'backbtn', 0, 'backbtn');
    this.emitQueue();
  }

  async seekTo(opts: { positionMs: number }): Promise<void> {
    this.cancelCrossfade();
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
    this.emitState();
  }

  async skipTo(opts: { index: number }): Promise<void> {
    this.cancelCrossfade();
    if (opts.index < 0 || opts.index >= this.queue.length) return;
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
    this.audio?.pause();
    this.closePlay('endplay');
    this.queue = [];
    this.baseQueue = [];
    this.index = -1;
    this.state = { ...this.state, current: null, playing: false, index: -1, positionMs: 0, durationMs: 0 };
    this.emitState();
    this.emitQueue();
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
    if (this.audio) {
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
    return { items: [...this.queue], index: this.index };
  }

  async getPlays(opts: {
    limit: number;
    beforeStart?: string;
    sinceStart?: string;
  }): Promise<{ plays: PlayEvent[] }> {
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
    this.writeStored(this.readStored().filter((p) => p.id !== opts.id));
  }

  async clearPlays(): Promise<void> {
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
  }): Promise<void> {
    this.replayConfig = {
      server: String(opts.server ?? '').trim().replace(/\/+$/, ''),
      token: String(opts.token ?? '').trim(),
      sendOutputNames: opts.sendOutputNames !== false,
      sendModel: opts.sendModel !== false,
    };
    try {
      localStorage.setItem(REPLAY_CONFIG_KEY, JSON.stringify(this.replayConfig));
    } catch {
      // best effort
    }
    this.emitSync();
    if (this.replayConfig.server && this.replayConfig.token) void this.syncNow();
  }

  async getSyncStatus(): Promise<SyncStatus> {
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

  /** One record in the EVENTS.md wire shape, with the hardware-name switches applied. */
  private wireEvent(play: PlayEvent, config: WebReplayConfig): Record<string, unknown> {
    const event = { ...play } as Record<string, unknown>;
    delete event.localFromDownload;
    delete event.localScrobbled;
    delete event.localSynced;
    delete event.localUploadError;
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
    const tracks = [...this.webDownloads.values()].sort((a, b) =>
      a.addedAt < b.addedAt ? -1 : a.addedAt > b.addedAt ? 1 : 0,
    );
    const usedBytes = tracks
      .filter((t) => t.status === 'done')
      .reduce((sum, t) => sum + (t.bytes || 0), 0);
    return { tracks, usedBytes, freeBytes: 0 };
  }

  async deleteDownloads(opts: { ids: string[] }): Promise<void> {
    for (const id of opts.ids) {
      this.webTransfers.get(id)?.abort();
      this.webTransfers.delete(id);
      this.webDownloads.delete(id);
    }
  }

  async deleteAllDownloads(): Promise<void> {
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
    event: string,
    fn: (data: never) => void,
  ): Promise<PluginListenerHandle> {
    return super.addListener(event, fn as (err: unknown, ...args: unknown[]) => void);
  }
}
