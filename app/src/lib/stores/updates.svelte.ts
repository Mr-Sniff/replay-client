/**
 * App updates: the Android app downloads its own next build from the Replay server
 * (GET /api/app/android) and opens the system installer. The Windows desktop app does the same
 * through the shell's electron-updater (GET /api/app/windows/latest.yml). The browser and the
 * Linux desktop never install anything; Linux shows how to update through its own scripts.
 */

import { Capacitor } from '@capacitor/core';
import type { PluginListenerHandle } from '@capacitor/core';
import { ReplayPlayer } from '../native/player';
import type {
  AppUpdateInfo,
  AppUpdateProgress,
  AppUpdateState,
} from '../native/player';
import { desktopApi, isDesktop } from '../desktop';
import type { DesktopUpdateProgress } from '../desktop';
import { settings } from './settings.svelte';

/** At most one automatic check per 6 hours. */
const LAST_CHECK_KEY = 'rp.update.lastCheck.v1';
const SIX_HOURS_MS = 6 * 60 * 60 * 1000;

class UpdatesStore {
  /** Shown before the first check: the Vite-baked version or the desktop shell version. */
  currentVersion = $state(__APP_VERSION__);
  available = $state(false);
  latest = $state<AppUpdateInfo | null>(null);
  checking = $state(false);
  checked = $state(false);
  state = $state<AppUpdateState | 'idle'>('idle');
  progress = $state(0);
  error = $state<string | null>(null);
  reason = $state<string | null>(null);
  /** Non-blocking start banner; offered on Android and Windows desktop. */
  bannerVisible = $state(false);
  readonly android = Capacitor.getPlatform() === 'android';
  /** True in the Windows desktop build, where the shell installs its own updates. */
  windows = $state(false);

  private started = false;
  private listener: Promise<PluginListenerHandle> | null = null;

  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (isDesktop && desktopApi) {
      try {
        const info = await desktopApi.platformInfo();
        if (info.version) this.currentVersion = info.version;
        this.windows = info.platform === 'win32';
      } catch {
        // keep the baked version
      }
      // The store lives for the whole app session; the subscription is never removed.
      desktopApi.onUpdateProgress?.((event) => this.applyDesktopProgress(event));
    }
    try {
      this.listener = ReplayPlayer.addListener('update', (event) => this.applyProgress(event));
      await this.listener;
    } catch {
      // no native updater in this runtime
    }
  }

  /** Called after login/start. Android and Windows desktop, at most once per 6 hours. */
  async checkOnStart(): Promise<void> {
    if (!this.android && !this.windows) return;
    let last = 0;
    try {
      last = Number(localStorage.getItem(LAST_CHECK_KEY) ?? '0') || 0;
    } catch {
      // storage unavailable: still check, just without the interval
    }
    if (Date.now() - last < SIX_HOURS_MS) return;
    await this.check(false);
  }

  /** Check the server. manual = the Settings button, which reports errors and "up to date". */
  async check(manual = true): Promise<void> {
    if (this.checking) return;
    this.checking = true;
    this.error = null;
    this.reason = null;
    if (this.state !== 'downloading' && this.state !== 'verifying') this.state = 'idle';
    try {
      if (this.windows) {
        await this.checkWindows(manual);
      } else {
        const result = await ReplayPlayer.checkForUpdate();
        this.checked = true;
        this.reason = result.reason ?? null;
        if (result.current?.versionName) this.currentVersion = result.current.versionName;
        this.available = Boolean(result.available && result.latest);
        this.latest = result.latest ?? null;
        if (!this.available) {
          this.state = 'idle';
          this.bannerVisible = false;
        } else if (!manual && this.android) {
          this.bannerVisible = true;
        }
      }
      if (!this.error && this.reason !== 'no-server') {
        try {
          localStorage.setItem(LAST_CHECK_KEY, String(Date.now()));
        } catch {
          // best effort
        }
      }
    } catch (err) {
      this.checked = true;
      this.error = err instanceof Error ? err.message : 'Could not check for updates';
    } finally {
      this.checking = false;
    }
  }

  /** Windows: the shell's electron-updater reads ${server}/app/windows/latest.yml. */
  private async checkWindows(manual: boolean): Promise<void> {
    const api = desktopApi;
    if (!api) {
      this.checked = true;
      this.reason = 'web';
      this.available = false;
      this.latest = null;
      this.state = 'idle';
      return;
    }
    const base = settings.s.replayServer;
    if (!base) {
      this.checked = true;
      this.reason = 'no-server';
      this.available = false;
      this.latest = null;
      this.state = 'idle';
      return;
    }

    const result = await api.updateCheck(base);
    this.checked = true;
    if (result.currentVersion) this.currentVersion = result.currentVersion;
    if (!result.supported) {
      this.reason = 'web';
      this.available = false;
      this.latest = null;
      this.state = 'idle';
      return;
    }
    if (result.error) {
      this.error = result.error;
      this.available = false;
      this.latest = null;
      this.state = 'idle';
      return;
    }

    this.available = Boolean(result.available && result.version);
    this.latest = this.available
      ? { versionCode: 0, versionName: result.version ?? '', size: result.size }
      : null;
    if (!this.available) {
      this.state = 'idle';
      this.bannerVisible = false;
    } else if (!manual) {
      this.bannerVisible = true;
    }
  }

  /** Download and verify the APK or installer. Resolves true when it is ready to install. */
  async download(): Promise<boolean> {
    if ((!this.android && !this.windows) || !this.latest || this.checking) return false;
    this.bannerVisible = false;
    this.error = null;
    this.progress = 0;
    this.state = 'downloading';
    try {
      if (this.windows) {
        const api = desktopApi;
        if (!api) return false;
        const result = await api.updateDownload();
        if (result.error) throw new Error(result.error);
      } else {
        await ReplayPlayer.downloadUpdate();
      }
      this.state = 'ready';
      this.progress = 1;
      return true;
    } catch (err) {
      this.state = 'error';
      this.error = err instanceof Error ? err.message : 'Could not download the update';
      return false;
    }
  }

  /** Open the installer; may resolve to "needsPermission" on Android 8+ without the setting. */
  async install(): Promise<void> {
    if (this.windows) {
      const api = desktopApi;
      if (!api) return;
      this.error = null;
      try {
        const result = await api.updateInstall();
        if (result.error) throw new Error(result.error);
      } catch (err) {
        this.state = 'error';
        this.error = err instanceof Error ? err.message : 'Could not install the update';
      }
      return;
    }
    if (!this.android) return;
    this.error = null;
    try {
      const result = await ReplayPlayer.installUpdate();
      if (result.state === 'needsPermission' || result.state === 'installing') {
        this.state = result.state as AppUpdateState;
      }
    } catch (err) {
      this.state = 'error';
      this.error = err instanceof Error ? err.message : 'Could not install the update';
    }
  }

  async downloadAndInstall(): Promise<void> {
    if (await this.download()) await this.install();
  }

  dismissBanner(): void {
    this.bannerVisible = false;
  }

  private applyProgress(event: AppUpdateProgress): void {
    if (event.state) this.state = event.state;
    if (typeof event.progress === 'number' && Number.isFinite(event.progress)) {
      this.progress = Math.max(0, Math.min(1, event.progress));
    }
    if (event.error) this.error = event.error;
    if (event.state === 'installing' || event.state === 'needsPermission') {
      this.bannerVisible = false;
    }
  }

  /** electron-updater progress is 0–100; the store keeps 0–1 like Android. */
  private applyDesktopProgress(event: DesktopUpdateProgress): void {
    if (this.state !== 'downloading') return;
    const percent = Number(event.percent);
    if (Number.isFinite(percent)) {
      this.progress = Math.max(0, Math.min(1, percent / 100));
    }
  }
}

export const updates = new UpdatesStore();
