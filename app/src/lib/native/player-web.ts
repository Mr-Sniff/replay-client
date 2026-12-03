/**
 * Browser fallback for the native ReplayPlayer plugin: an <audio> element, an in-memory queue and
 * the same tracking rules (msPlayed only while playing, reasons, seeks, ULID ids) kept in
 * localStorage. Lets the UI run with `npm run dev` without Android.
 *
 * Downloads are not supported here and reject with a friendly message.
 */

import { WebPlugin } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import type {
  DownloadSettings,
  DownloadedTrack,
  NetworkState,
  PlayEvent,
  PlayerConfig,
  PlayerState,
  QueueState,
  ReasonEnd,
  ReasonStart,
  RepeatMode,
  ReplayPlayerPlugin,
  TrackItem,
} from './player';

const STORE_KEY = 'rp.web.plays.v1';
const MAX_STORED = 5000;
const ULID_CHARS = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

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
  private downloadSettings: DownloadSettings = { wifiOnly: true, limitBytes: 0 };

  constructor() {
    super();
    if (typeof window !== 'undefined') {
      window.addEventListener('pagehide', () => {
        if (this.currentPlay) this.closePlay('appclose');
      });
      window.addEventListener('online', () => this.emitNetwork());
      window.addEventListener('offline', () => this.emitNetwork());
      this.tickTimer = setInterval(() => this.tick(), 1000);
    }
  }

  /* ---------- audio ---------- */

  private getAudio(): HTMLAudioElement {
    if (!this.audio) {
      const audio = new Audio();
      audio.preload = 'auto';
      audio.addEventListener('timeupdate', () => this.onTimeUpdate());
      audio.addEventListener('play', () => {
        this.state.playing = true;
        this.pausedAt = 0;
        this.clearPauseTimer();
        this.scrobbled = this.currentPlay?.localScrobbled ?? false;
        this.emitState();
      });
      audio.addEventListener('pause', () => {
        if (this.audio && this.audio.ended) return;
        this.state.playing = false;
        this.pausedAt = Date.now();
        this.schedulePauseTimeout();
        this.emitState();
      });
      audio.addEventListener('waiting', () => {
        this.state.buffering = true;
        this.emitState();
      });
      audio.addEventListener('playing', () => {
        this.state.buffering = false;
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

  private onTimeUpdate(): void {
    const audio = this.audio;
    const play = this.currentPlay;
    if (!audio || !play) return;
    const t = audio.currentTime;
    const delta = t - this.lastMediaTime;
    this.lastMediaTime = t;
    if (this.settingSrc) return;
    if (this.state.playing && delta > 0 && delta < 2.5) {
      this.msPlayed += delta * 1000;
      play.msPlayed = Math.round(this.msPlayed);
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
    if (this.currentPlay && this.state.playing) this.emitState();
  }

  private onEnded(): void {
    const play = this.currentPlay;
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

  private newPlay(reason: ReasonStart, item: TrackItem): PlayEvent {
    const config = this.config;
    const network = this.network();
    return {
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
      track: {
        title: item.title,
        artist: item.artist,
        album: item.album,
        durationMs: item.durationMs,
        navidromeId: item.id,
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
    play.localScrobbled = this.scrobbled;
    this.writeStored(
      this.readStored().filter((p) => p.id !== play.id).concat({ ...play }).slice(-MAX_STORED),
    );
    this.currentPlay = null;
    this.msPlayed = 0;
    this.scrobbled = false;
    this.notifyListeners('play', { ...play });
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

  private startTrack(index: number, reason: ReasonStart, positionMs = 0): void {
    const item = this.queue[index];
    if (!item) return;
    if (this.currentPlay) this.closePlay('fwdbtn');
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
    this.settingSrc = true;
    this.msPlayed = 0;
    this.scrobbled = false;
    this.lastMediaTime = positionMs / 1000;
    audio.src = item.streamUrl;
    audio.currentTime = positionMs / 1000;
    const play = this.newPlay(reason, item);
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
    this.state = { ...this.state };
    this.notifyListeners('state', { ...this.state });
  }

  private emitQueue(): void {
    this.notifyListeners('queue', { items: [...this.queue], index: this.index });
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

  /* ---------- plugin API ---------- */

  async configure(config: PlayerConfig): Promise<void> {
    this.config = config;
    this.emitNetwork();
  }

  async setQueue(opts: {
    items: TrackItem[];
    startIndex: number;
    startPositionMs?: number;
    shuffle?: boolean;
    reason?: ReasonStart;
  }): Promise<void> {
    const items = [...opts.items];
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
    if (this.audio?.ended && this.queue.length) {
      this.startTrack(Math.max(0, this.index), 'appload');
      return;
    }
    if (!this.audio || !this.state.current) {
      if (this.queue.length) this.startTrack(Math.max(0, this.index), 'appload');
      return;
    }
    if (!this.currentPlay) {
      // resuming after a pause timeout: that play was closed, so a new record starts here
      this.currentPlay = this.newPlay('unknown', this.state.current);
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
    this.audio?.pause();
    this.state.playing = false;
    this.emitState();
  }

  async toggle(): Promise<void> {
    if (this.state.playing) await this.pause();
    else await this.play();
  }

  async next(): Promise<void> {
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
    if (!this.state.current) return;
    if ((this.state.positionMs || 0) > 3000 || this.index <= 0) {
      await this.seekTo({ positionMs: 0 });
      return;
    }
    this.startTrack(this.index - 1, 'backbtn');
    this.emitQueue();
  }

  async seekTo(opts: { positionMs: number }): Promise<void> {
    if (!this.audio || !this.currentPlay) return;
    const seconds = Math.max(0, opts.positionMs / 1000);
    this.audio.currentTime = seconds;
    this.lastMediaTime = seconds;
    this.state.positionMs = opts.positionMs;
    this.currentPlay.seeks += 1;
    this.emitState();
  }

  async skipTo(opts: { index: number }): Promise<void> {
    if (opts.index < 0 || opts.index >= this.queue.length) return;
    this.startTrack(opts.index, 'clickrow');
    this.emitQueue();
  }

  async addNext(opts: { items: TrackItem[] }): Promise<void> {
    const at = this.index >= 0 ? this.index + 1 : this.queue.length;
    this.queue.splice(at, 0, ...opts.items);
    this.baseQueue.push(...opts.items);
    this.emitQueue();
  }

  async addToQueue(opts: { items: TrackItem[] }): Promise<void> {
    this.queue.push(...opts.items);
    this.baseQueue.push(...opts.items);
    this.emitQueue();
  }

  async removeAt(opts: { index: number }): Promise<void> {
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
    this.emitState();
  }

  async getState(): Promise<PlayerState> {
    if (this.audio) {
      this.state.positionMs = Math.round((this.audio.currentTime || 0) * 1000);
      if (!Number.isNaN(this.audio.duration) && this.audio.duration > 0) {
        this.state.durationMs = Math.round(this.audio.duration * 1000);
      }
    }
    return { ...this.state };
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

  async download(): Promise<void> {
    throw new Error('Downloads are not supported in the browser.');
  }

  async getDownloads(): Promise<{
    tracks: DownloadedTrack[];
    usedBytes: number;
    freeBytes: number;
  }> {
    return { tracks: [], usedBytes: 0, freeBytes: 0 };
  }

  async deleteDownloads(): Promise<void> {
    // nothing stored in the browser
  }

  async deleteAllDownloads(): Promise<void> {
    // nothing stored in the browser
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
    event: string,
    fn: (data: never) => void,
  ): Promise<PluginListenerHandle> {
    return super.addListener(event, fn as (err: unknown, ...args: unknown[]) => void);
  }
}
