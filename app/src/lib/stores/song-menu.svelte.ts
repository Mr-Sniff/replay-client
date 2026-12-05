/** The global song action sheet (phone) or context menu (desktop). */

import type { Song } from '../api/subsonic';

export interface SongMenuAnchor {
  x: number;
  y: number;
}

class SongMenuStore {
  song = $state<Song | null>(null);
  /** Pointer position for the desktop context menu; null for other opens. */
  anchor = $state<SongMenuAnchor | null>(null);

  open(song: Song, anchor?: SongMenuAnchor): void {
    this.song = song;
    this.anchor = anchor ?? null;
  }

  close(): void {
    this.song = null;
    this.anchor = null;
  }
}

export const songMenu = new SongMenuStore();
