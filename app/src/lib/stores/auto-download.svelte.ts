/**
 * Auto-download: followed playlists, albums and artists.
 *
 * The followed list lives in Capacitor Preferences (localStorage in the browser) and in the
 * desktop shell's kv store. A check fetches
 * each source from the server, compares its songs with what the download manager already has and
 * queues the missing ones. Checks run when the app starts, when it returns to the foreground and at
 * most every 30 minutes; "Check now" in the download manager forces one.
 */

import { Capacitor } from '@capacitor/core';
import { Preferences } from '@capacitor/preferences';
import { App as CapacitorApp } from '@capacitor/app';
import type { Song, Subsonic } from '../api/subsonic';
import type { DownloadGroup } from '../native/player';
import { ReplayPlayer } from '../native/player';
import { auth } from './auth.svelte';
import { downloads } from './downloads.svelte';
import { settings } from './settings.svelte';
import { desktopApi, isDesktop } from '../desktop';
import { removeDownloads, tracksOf } from '../play';

const FOLLOW_KEY = 'rp.autoDownload.v1';
export const AUTO_DOWNLOAD_INTERVAL_MS = 30 * 60 * 1000;

export type FollowType = 'playlist' | 'album' | 'artist';

export interface FollowedSource {
  type: FollowType;
  id: string;
  name: string;
  songCount: number;
  enabled: boolean;
}

export interface FollowInput {
  type: FollowType;
  id: string;
  name: string;
  songCount?: number;
}

interface SongGroup {
  group: DownloadGroup;
  songs: Song[];
}

function sameSource(a: { type: FollowType; id: string }, b: { type: FollowType; id: string }): boolean {
  return a.type === b.type && a.id === b.id;
}

class AutoDownloadStore {
  sources = $state<FollowedSource[]>([]);
  ready = $state(false);
  /** True while a check is fetching sources or queuing songs. */
  checking = $state(false);
  /** Epoch ms of the last completed check, used for the 30-minute throttle. */
  lastCheck = $state(0);

  private started = false;
  private timer: ReturnType<typeof setInterval> | null = null;

  async init(): Promise<void> {
    if (this.ready) return;
    try {
      const stored = isDesktop && desktopApi
        ? await desktopApi.kvGet(FOLLOW_KEY)
        : JSON.parse((await Preferences.get({ key: FOLLOW_KEY })).value ?? 'null') as unknown;
      if (Array.isArray(stored)) {
        const next: FollowedSource[] = [];
        for (const raw of stored) {
          if (!raw || typeof raw !== 'object') continue;
          const row = raw as Record<string, unknown>;
          const type = row.type;
          const id = row.id;
          if (type !== 'playlist' && type !== 'album' && type !== 'artist') continue;
          if (typeof id !== 'string' || !id) continue;
          if (next.some((s) => sameSource(s, { type, id }))) continue;
          next.push({
            type,
            id,
            name: typeof row.name === 'string' && row.name ? row.name : id,
            songCount: typeof row.songCount === 'number' ? row.songCount : 0,
            enabled: row.enabled !== false,
          });
        }
        this.sources = next;
      }
    } catch {
      // corrupted storage: start with no follows
    }
    this.ready = true;
  }

  isFollowing(type: FollowType, id: string): boolean {
    return this.sources.some((source) => sameSource(source, { type, id }));
  }

  source(type: FollowType, id: string): FollowedSource | undefined {
    return this.sources.find((source) => sameSource(source, { type, id }));
  }

  /** Follow a source and immediately download whatever is missing. Returns how many were queued. */
  async follow(input: FollowInput): Promise<number> {
    await this.init();
    if (this.isFollowing(input.type, input.id)) {
      await this.setEnabled(input.type, input.id, true);
      return 0;
    }
    this.sources = [
      ...this.sources,
      {
        type: input.type,
        id: input.id,
        name: input.name,
        songCount: input.songCount ?? 0,
        enabled: true,
      },
    ];
    await this.persist();
    const source = this.source(input.type, input.id);
    if (!source) return 0;
    try {
      const ids = await this.refreshSource(source);
      if (ids.length) downloads.noteBatch(ids);
      await this.persist();
      return ids.length;
    } catch {
      // The follow is saved; the next check retries.
      return 0;
    }
  }

  /** Unfollow. Files are removed only when the "delete files when unfollowing" setting is on. */
  async unfollow(type: FollowType, id: string): Promise<void> {
    const source = this.source(type, id);
    this.sources = this.sources.filter((entry) => !sameSource(entry, { type, id }));
    await this.persist();
    if (!source || !settings.s.deleteDownloadsOnUnfollow) return;
    const ids =
      source.type === 'artist'
        ? downloads.done
            .filter(
              (track) => track.item.artistId === source.id || track.item.artist === source.name,
            )
            .map((track) => track.id)
        : downloads.done
            .filter((track) =>
              track.groups.some((group) => group.type === source.type && group.id === source.id),
            )
            .map((track) => track.id);
    if (ids.length) await removeDownloads(ids);
  }

  async setEnabled(type: FollowType, id: string, enabled: boolean): Promise<void> {
    this.sources = this.sources.map((source) =>
      sameSource(source, { type, id }) ? { ...source, enabled } : source,
    );
    await this.persist();
  }

  async toggle(source: FollowedSource): Promise<void> {
    const enabled = !source.enabled;
    await this.setEnabled(source.type, source.id, enabled);
    if (enabled) {
      const entry = this.source(source.type, source.id);
      if (entry) {
        try {
          const ids = await this.refreshSource(entry);
          if (ids.length) downloads.noteBatch(ids);
        } catch {
          // next scheduled check retries
        }
      }
    }
  }

  /** Fetch every enabled source. force bypasses the 30-minute throttle. */
  async check(force = false): Promise<number> {
    if (this.checking) return 0;
    if (!auth.session) return 0;
    if (!force && Date.now() - this.lastCheck < AUTO_DOWNLOAD_INTERVAL_MS) return 0;
    this.checking = true;
    const queued: string[] = [];
    try {
      for (const source of this.sources) {
        if (!source.enabled) continue;
        try {
          queued.push(...(await this.refreshSource(source)));
        } catch {
          // one unreachable source must not stop the others
        }
      }
      if (queued.length) downloads.noteBatch(queued);
      this.lastCheck = Date.now();
      await this.persist();
    } finally {
      this.checking = false;
    }
    return queued.length;
  }

  /** Register foreground listeners and the periodic check. Safe to call more than once. */
  start(): void {
    if (this.started) return;
    this.started = true;
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibility);
    }
    if (Capacitor.isNativePlatform()) {
      void CapacitorApp.addListener('resume', () => {
        void this.check(false);
      }).catch(() => undefined);
    }
    this.timer = setInterval(() => void this.check(false), AUTO_DOWNLOAD_INTERVAL_MS);
    void this.check(false);
  }

  /** Stop listening and checking (used by tests and on teardown). */
  stop(): void {
    this.started = false;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibility);
    }
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  private onVisibility = (): void => {
    if (typeof document !== 'undefined' && document.visibilityState === 'visible') {
      void this.check(false);
    }
  };

  private async persist(): Promise<void> {
    try {
      if (isDesktop && desktopApi) {
        await desktopApi.kvSet(FOLLOW_KEY, this.sources);
      } else {
        await Preferences.set({ key: FOLLOW_KEY, value: JSON.stringify(this.sources) });
      }
    } catch {
      // storage unavailable: the follows last for this session
    }
  }

  /** Queue anything in this source that is not downloaded yet. Returns the queued track ids. */
  private async refreshSource(source: FollowedSource): Promise<string[]> {
    const client = auth.require();
    const groups = await this.collect(client, source);
    const ids: string[] = [];
    let total = 0;
    for (const { group, songs } of groups) {
      total += songs.length;
      const missing = songs.filter((song) => !downloads.known(song.id));
      if (!missing.length) continue;
      const items = tracksOf(missing);
      await ReplayPlayer.download({ items, group });
      ids.push(...items.map((item) => item.id));
    }
    if (source.songCount !== total) {
      this.sources = this.sources.map((entry) =>
        sameSource(entry, source) ? { ...entry, songCount: total } : entry,
      );
    }
    return ids;
  }

  /** The current server songs for a source, split into the groups they belong to. */
  private async collect(client: Subsonic, source: FollowedSource): Promise<SongGroup[]> {
    if (source.type === 'playlist') {
      const playlist = await client.getPlaylist(source.id);
      return [
        {
          group: { type: 'playlist', id: source.id, name: source.name },
          songs: playlist.entry ?? [],
        },
      ];
    }
    if (source.type === 'album') {
      const album = await client.getAlbum(source.id);
      return [
        {
          group: { type: 'album', id: source.id, name: source.name },
          songs: album.song ?? [],
        },
      ];
    }
    const artist = await client.getArtist(source.id);
    const groups: SongGroup[] = [];
    for (const album of artist.album ?? []) {
      if ((album.songCount ?? album.song?.length ?? 0) === 0) continue;
      const full = album.song?.length ? album : await client.getAlbum(album.id);
      if (!full.song?.length) continue;
      groups.push({
        group: { type: 'album', id: album.id, name: full.name || album.name },
        songs: full.song,
      });
    }
    return groups;
  }
}

export const autoDownload = new AutoDownloadStore();
