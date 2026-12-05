'use strict';

/**
 * Preload bridge for Replay Player desktop.
 *
 * Exposes window.replayDesktop — a plain, promise-based API. No Node, no ipcRenderer and no paths
 * reach the renderer; the main process owns all file IO and validates every argument.
 *
 * @typedef {Object} PlatformInfo
 * @property {string} platform    Node platform: "linux" | "win32" (also "darwin" if ever built)
 * @property {string} arch        "x64" | "arm64" | ...
 * @property {string} version     App version, e.g. "1.0.0"
 * @property {string} osRelease   OS release string, e.g. "6.8.0-49-generic" / "10.0.22631"
 * @property {string} model       Hostname-free hardware model, e.g. "LENOVO 20XWCTO1WW"
 * @property {'desktop'|'laptop'} kind  Detected from /sys/class/power_supply/BAT* (Linux);
 *                                     desktops on Windows for now, the renderer may refine with
 *                                     the Battery API.
 *
 * @typedef {{ id: string, url: string, ext?: string, coverUrl?: string,
 *             meta?: Record<string, unknown> }} DownloadOptions
 * @typedef {{ id: string, bytes: number, total: number,
 *             state: 'queued'|'downloading'|'done'|'error'|'cancelled'|'deleted',
 *             error?: string, path?: string, coverPath?: string, size?: number }} DownloadProgress
 * @typedef {{ id: string, path: string, coverPath: string|null, size: number,
 *             addedAt: string, ext: string, meta: Record<string, unknown>,
 *             status: 'done' }} DownloadedTrackInfo
 * @typedef {{ id: string, bytes?: number, totalBytes?: number, state?: string }} DownloadHandle
 * @typedef {{ usedBytes: number, freeBytes: number|null }} DownloadUsage
 * @typedef {{ limit?: number, before?: string|number }} ListRecordsOptions
 * @typedef {{ server: string, token: string, body: unknown }} PostEventsOptions
 * @typedef {{ status: number, json: unknown }} PostEventsResult
 */

const { contextBridge, ipcRenderer } = require('electron');

const invoke = (channel, ...args) => ipcRenderer.invoke(channel, ...args);

/**
 * Subscribe to a main-process event. Returns an unsubscribe function.
 * @param {string} channel
 * @param {(payload: any) => void} callback
 */
function subscribe(channel, callback) {
  if (typeof callback !== 'function') throw new TypeError('callback must be a function');
  const listener = (_event, payload) => {
    try {
      callback(payload);
    } catch (error) {
      // A throwing renderer callback must not break later events.
      console.error(`[replayDesktop] ${channel} listener failed:`, error);
    }
  };
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

const api = {
  /** Marks this as the Electron shell (vs. Android native or a plain browser). */
  isDesktop: true,

  /* ---- platform / window ---- */

  /** @returns {Promise<PlatformInfo>} */
  platformInfo: () => invoke('desktop:platform-info'),

  /** @returns {Promise<boolean>} */
  setTitle: (title) => invoke('desktop:set-title', title),

  /** Open an http(s) link in the user's default browser. @returns {Promise<boolean>} */
  openExternal: (url) => invoke('desktop:open-external', url),

  /** Hide to tray instead of quitting when the window is closed. @returns {Promise<boolean>} */
  setCloseToTray: (enabled) => invoke('desktop:set-close-to-tray', Boolean(enabled)),

  /* ---- downloads (main process streams to userData/library) ---- */

  /**
   * Start a track download. Progress arrives via onDownloadProgress.
   * @param {DownloadOptions} options
   * @returns {Promise<DownloadHandle>}
   */
  download: (options) => invoke('download:start', options),

  /** Abort an in-flight or queued download. @returns {Promise<boolean>} */
  cancelDownload: (id) => invoke('download:cancel', id),

  /** Remove downloaded files and their index entries. @returns {Promise<{removed: number}>} */
  deleteDownloads: (ids) => invoke('download:delete', ids),

  /** Completed downloads, newest first. `path`/`coverPath` are media:// URLs. */
  listDownloads: () => invoke('download:list'),

  /** @returns {Promise<DownloadUsage>} */
  downloadUsage: () => invoke('download:usage'),

  /**
   * @param {(progress: DownloadProgress) => void} callback
   * @returns {() => void} unsubscribe
   */
  onDownloadProgress: (callback) => subscribe('download-progress', callback),

  /* ---- durable key/value store (replaces localStorage for app state) ---- */

  kvGet: (key) => invoke('store:kv-get', key),
  kvSet: (key, value) => invoke('store:kv-set', key, value),
  kvDelete: (key) => invoke('store:kv-delete', key),

  /* ---- play records (NDJSON, survives reloads and uploads) ---- */

  /** Append one completed/updated record. The record must have a ULID-like `id`. */
  appendRecord: (record) => invoke('records:append', record),

  /** Merge a patch into an existing record (e.g. upload state). */
  updateRecord: (id, patch) => invoke('records:update', id, patch),

  /**
   * Records newest first. Pass the previous page's last `id` (or its `start` ISO string) as
   * `before` to page backwards.
   * @param {ListRecordsOptions} [options]
   */
  listRecords: (options) => invoke('records:list', options),

  /** Mark records as successfully uploaded. @returns {Promise<{updated: number}>} */
  markUploaded: (ids) => invoke('records:mark-uploaded', ids),

  /* ---- secrets (safeStorage-encrypted; plain 0600 when no keyring) ---- */

  /** @returns {Promise<{encrypted: boolean}>} */
  secretSet: (name, value) => invoke('secrets:set', name, value),

  /** @returns {Promise<string|null>} */
  secretGet: (name) => invoke('secrets:get', name),

  /** Whether new secrets will be encrypted (Linux without a keyring gives false). */
  secretsInfo: () => invoke('secrets:info'),

  /* ---- Replay upload (done in main, so no CORS) ---- */

  /** @returns {Promise<PostEventsResult>} */
  postEvents: (options) => invoke('replay:post-events', options),

  /** Generic Replay API call in the main process (no CORS). @returns {Promise<PostEventsResult>} */
  replayRequest: (options) => invoke('replay:request', options),

  /** @returns {Promise<{status: number, ok: boolean, error?: string}>} */
  healthz: (server) => invoke('replay:healthz', server),

  /* ---- shell -> renderer events ---- */

  /**
   * Global media keys (playpause | next | previous | stop). Chromium's mediaSession already covers
   * SMTC/MPRIS; this is the extra globalShortcut layer when other apps do not own the key.
   * @param {(action: 'playpause'|'next'|'previous'|'stop') => void} callback
   * @returns {() => void} unsubscribe
   */
  onMediaKey: (callback) => subscribe('media-key', callback),

  /**
   * Tray menu actions (play-pause | next | previous).
   * @param {(action: 'play-pause'|'next'|'previous') => void} callback
   * @returns {() => void} unsubscribe
   */
  onTrayAction: (callback) => subscribe('tray-action', callback),
};

contextBridge.exposeInMainWorld('replayDesktop', Object.freeze(api));
