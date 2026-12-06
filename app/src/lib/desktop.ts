/**
 * Electron shell detection and typed access to `window.replayDesktop`.
 *
 * The preload bridge (`desktop/preload.js`) exposes this API only inside the desktop app. In a
 * plain browser and in the Android WebView it is absent, so `isDesktop` stays false and every
 * desktop branch in the app is skipped. Keep this the single place that touches the global.
 */

export interface DesktopPlatformInfo {
  platform: string;
  arch: string;
  version: string;
  osRelease: string;
  model: string;
  kind: 'desktop' | 'laptop';
}

export interface DesktopDownloadOptions {
  id: string;
  url: string;
  ext?: string;
  coverUrl?: string;
  meta?: Record<string, unknown>;
}

export interface DesktopDownloadProgress {
  id: string;
  bytes: number;
  total: number;
  state: 'queued' | 'downloading' | 'done' | 'error' | 'cancelled' | 'deleted';
  error?: string;
  path?: string;
  coverPath?: string;
  size?: number;
}

export interface DesktopDownloadedTrack {
  id: string;
  path: string;
  coverPath: string | null;
  size: number;
  addedAt: string;
  ext: string;
  meta: Record<string, unknown>;
  status: 'done';
}

export interface DesktopDownloadUsage {
  usedBytes: number;
  freeBytes: number | null;
}

export interface DesktopRecordPage {
  limit?: number;
  before?: string | number;
}

export interface DesktopPostEventsResult {
  status: number;
  json: unknown;
}

/* ---------- in-app updates (Windows installer) ---------- */

export interface DesktopUpdateCheck {
  supported: boolean;
  currentVersion?: string;
  available?: boolean;
  version?: string;
  size?: number;
  error?: string;
}

export interface DesktopUpdateResult {
  supported: boolean;
  error?: string;
}

export interface DesktopUpdateProgress {
  /** 0–100. */
  percent: number;
}

/* ---------- casting (Chromecast / Google TV and DLNA) ---------- */

export interface DesktopCastDevice {
  id: string;
  name: string;
  type: 'chromecast' | 'dlna';
  model?: string;
}

export interface DesktopCastItem {
  id: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  streamUrl: string;
  /** MP3 320 stream used when the renderer cannot decode the original codec. */
  transcodeUrl?: string;
  coverUrl?: string;
  /** MIME type of streamUrl, e.g. "audio/flac". */
  contentType?: string;
  suffix?: string;
}

export interface DesktopCastStartOptions {
  deviceId: string;
  items: DesktopCastItem[];
  index: number;
  positionMs: number;
  repeat?: 'off' | 'all' | 'one';
  /** 0 = the default relay port (45000), falling back to a random free port. */
  relayPort?: number;
}

export type DesktopCastControlAction =
  | 'play'
  | 'pause'
  | 'seek'
  | 'next'
  | 'previous'
  | 'skipTo'
  | 'repeat'
  | 'stop'
  | 'volume';

export interface DesktopCastControlOptions {
  action: DesktopCastControlAction;
  value?: number | 'off' | 'all' | 'one';
}

export interface DesktopCastStatus {
  active: boolean;
  deviceName: string;
  type: 'chromecast' | 'dlna';
  playing: boolean;
  positionMs: number;
  durationMs: number;
  index: number;
  volume: number;
  ended?: boolean;
  /** Why the session ended, shown as a toast. */
  message?: string;
  /** Linux: the active firewall likely blocked the TV; offer the one-click pkexec flow. */
  firewall?: DesktopCastFirewall;
}

export interface DesktopCastFirewall {
  tool: 'ufw' | 'firewalld';
  port: number;
  /** Network CIDR of the interface the relay is bound to, e.g. "192.168.3.0/24". */
  subnet: string;
  deviceId?: string;
}

export interface DesktopCastFirewallResult {
  ok: boolean;
  error?: string;
}

export type DesktopMediaKey = 'playpause' | 'next' | 'previous' | 'stop';
export type DesktopTrayAction = 'play-pause' | 'next' | 'previous';

/** The renderer-facing API implemented in `desktop/preload.js`. */
export interface ReplayDesktopApi {
  readonly isDesktop: true;
  platformInfo(): Promise<DesktopPlatformInfo>;
  setTitle(title: string): Promise<boolean>;
  openExternal(url: string): Promise<boolean>;
  setCloseToTray(enabled: boolean): Promise<boolean>;

  /** Windows installer only; `supported` is false on Linux and in development. */
  updateCheck(baseUrl: string): Promise<DesktopUpdateCheck>;
  updateDownload(): Promise<DesktopUpdateResult>;
  updateInstall(): Promise<DesktopUpdateResult>;
  onUpdateProgress(callback: (progress: DesktopUpdateProgress) => void): () => void;

  download(options: DesktopDownloadOptions): Promise<{ id: string; state: string }>;
  cancelDownload(id: string): Promise<boolean>;
  deleteDownloads(ids: string[]): Promise<{ removed: number }>;
  listDownloads(): Promise<DesktopDownloadedTrack[]>;
  downloadUsage(): Promise<DesktopDownloadUsage>;
  onDownloadProgress(
    callback: (progress: DesktopDownloadProgress) => void,
  ): () => void;

  kvGet(key: string): Promise<unknown | null>;
  kvSet(key: string, value: unknown): Promise<boolean>;
  kvDelete(key: string): Promise<boolean>;

  appendRecord(record: Record<string, unknown>): Promise<Record<string, unknown>>;
  updateRecord(
    id: string,
    patch: Record<string, unknown>,
  ): Promise<Record<string, unknown> | null>;
  listRecords(options?: DesktopRecordPage): Promise<Record<string, unknown>[]>;
  markUploaded(ids: string[]): Promise<{ updated: number }>;

  secretSet(name: string, value: string): Promise<{ encrypted: boolean }>;
  secretGet(name: string): Promise<string | null>;
  secretsInfo(): Promise<{ encrypted: boolean }>;

  postEvents(options: {
    server: string;
    token: string;
    body: unknown;
  }): Promise<DesktopPostEventsResult>;
  /** Generic Replay API call (sessions, commands) from the main process, so no CORS. */
  replayRequest(options: {
    server: string;
    token: string;
    method: 'GET' | 'PUT' | 'POST' | 'DELETE';
    path: string;
    body?: unknown;
  }): Promise<DesktopPostEventsResult>;
  healthz(server: string): Promise<{ status: number; ok: boolean; error?: string }>;

  castDiscoverStart(): Promise<{ devices: DesktopCastDevice[]; scanning: boolean }>;
  castDiscoverStop(): Promise<boolean>;
  castStart(options: DesktopCastStartOptions): Promise<DesktopCastStatus>;
  castControl(options: DesktopCastControlOptions): Promise<DesktopCastStatus>;
  /** Desktop (Linux): allow the relay port through the firewall with pkexec. */
  castAllowFirewall(options: {
    tool: 'ufw' | 'firewalld';
    port: number;
    subnet: string;
  }): Promise<DesktopCastFirewallResult>;
  onCastDevices(
    callback: (event: { devices: DesktopCastDevice[]; scanning: boolean }) => void,
  ): () => void;
  onCastStatus(callback: (status: DesktopCastStatus) => void): () => void;

  onMediaKey(callback: (action: DesktopMediaKey) => void): () => void;
  onTrayAction(callback: (action: DesktopTrayAction) => void): () => void;
}

declare global {
  interface Window {
    replayDesktop?: ReplayDesktopApi;
  }
}

/** The bridge when running inside the Electron shell, otherwise null. */
export const desktopApi: ReplayDesktopApi | null =
  typeof window !== 'undefined' && window.replayDesktop?.isDesktop === true
    ? window.replayDesktop
    : null;

/** True only in the Electron shell; the Android app and browsers stay on the mobile layout. */
export const isDesktop = desktopApi !== null;
