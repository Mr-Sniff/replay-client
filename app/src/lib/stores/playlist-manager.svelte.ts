/** The global "Manage playlists" sheet, opened from a row swipe or the song menu. */

import type { Song } from '../api/subsonic';

class PlaylistManagerStore {
  song = $state<Song | null>(null);
  /** Bumped after a playlist's songs changed, so open playlist screens reload. */
  changed = $state(0);

  bump(): void {
    this.changed += 1;
  }

  open(song: Song): void {
    this.song = song;
  }

  close(): void {
    this.song = null;
  }
}

export const playlistManager = new PlaylistManagerStore();
