/** Downloaded tracks, kept in sync with the native download manager. */

import { Capacitor } from '@capacitor/core';
import { ReplayPlayer } from '../native/player';
import type { DownloadedTrack, DownloadStatus } from '../native/player';

/** Cover URL for a downloaded track: local file when the native side saved one. */
export function downloadCover(track: DownloadedTrack | undefined): string {
  if (!track) return '';
  if (track.coverPath) {
    try {
      return Capacitor.convertFileSrc(track.coverPath);
    } catch {
      return track.item.coverUrl ?? '';
    }
  }
  return track.item.coverUrl ?? '';
}

export interface DownloadGroupView {
  key: string;
  type: 'album' | 'playlist' | 'track' | 'other';
  id: string;
  name: string;
  tracks: DownloadedTrack[];
  bytes: number;
}

class DownloadsStore {
  tracks = $state<DownloadedTrack[]>([]);
  usedBytes = $state(0);
  freeBytes = $state(0);
  ready = $state(false);
  /** Ids enqueued by the most recent download action, for the "3 of 12" overall progress. */
  batchIds = $state<string[]>([]);

  private started = false;

  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.refresh();
  }

  /** Upsert from the player's 'downloads' event. */
  applyEvent(track: DownloadedTrack): void {
    const at = this.tracks.findIndex((t) => t.id === track.id);
    if (at >= 0) {
      const next = [...this.tracks];
      next[at] = track;
      this.tracks = next;
    } else {
      this.tracks = [...this.tracks, track];
    }
    // progress events are frequent; only re-read the totals when a file settles
    if (track.status === 'done' || track.status === 'failed') void this.refreshTotals();
  }

  async refresh(): Promise<void> {
    try {
      const res = await ReplayPlayer.getDownloads();
      this.tracks = res.tracks;
      this.usedBytes = res.usedBytes;
      this.freeBytes = res.freeBytes;
    } catch {
      // browser fallback / native not ready
    }
    this.ready = true;
  }

  private async refreshTotals(): Promise<void> {
    try {
      const res = await ReplayPlayer.getDownloads();
      this.usedBytes = res.usedBytes;
      this.freeBytes = res.freeBytes;
    } catch {
      this.usedBytes = this.tracks.reduce((sum, t) => sum + (t.bytes || 0), 0);
    }
  }

  byId(id: string): DownloadedTrack | undefined {
    return this.tracks.find((t) => t.id === id && t.status === 'done');
  }

  statusOf(id: string): DownloadStatus | undefined {
    return this.tracks.find((t) => t.id === id)?.status;
  }

  /** True while a track is queued, downloading or done; failed tracks may be retried. */
  known(id: string): boolean {
    const status = this.statusOf(id);
    return status === 'queued' || status === 'downloading' || status === 'done';
  }

  get done(): DownloadedTrack[] {
    return this.tracks.filter((t) => t.status === 'done');
  }

  get active(): DownloadedTrack[] {
    return this.tracks.filter((t) => t.status === 'queued' || t.status === 'downloading');
  }

  get failed(): DownloadedTrack[] {
    return this.tracks.filter((t) => t.status === 'failed');
  }

  /** Remember which tracks the latest download action queued. */
  noteBatch(ids: string[]): void {
    this.batchIds = [...new Set(ids)];
  }

  get batchTotal(): number {
    return this.batchIds.length;
  }

  get batchDone(): number {
    return this.batchIds.filter((id) => Boolean(this.byId(id))).length;
  }

  /** 0..1 for a track's download progress. */
  progressOf(track: DownloadedTrack): number {
    if (track.status === 'done') return 1;
    if (track.totalBytes > 0) {
      return Math.max(0, Math.min(1, track.bytes / track.totalBytes));
    }
    return 0;
  }

  /** Group downloaded tracks back into the albums/playlists they came from. */
  get groups(): DownloadGroupView[] {
    const map = new Map<string, DownloadGroupView>();
    for (const track of this.done) {
      const groups = track.groups.length
        ? track.groups
        : [{ type: 'track' as const, id: track.id, name: track.item.title }];
      for (const group of groups) {
        const key = `${group.type}:${group.id}`;
        let view = map.get(key);
        if (!view) {
          view = {
            key,
            type: group.type,
            id: group.id,
            name: group.name,
            tracks: [],
            bytes: 0,
          };
          map.set(key, view);
        }
        view.tracks.push(track);
        view.bytes += track.bytes || 0;
      }
    }
    return [...map.values()].sort((a, b) => b.tracks.length - a.tracks.length);
  }
}

export const downloads = new DownloadsStore();
