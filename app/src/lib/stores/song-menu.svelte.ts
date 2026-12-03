/** The global song action sheet ("…" on any track). */

import type { Song } from '../api/subsonic';

class SongMenuStore {
  song = $state<Song | null>(null);

  open(song: Song): void {
    this.song = song;
  }

  close(): void {
    this.song = null;
  }
}

export const songMenu = new SongMenuStore();
