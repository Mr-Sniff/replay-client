/** Cached library browsing data, so leaving and returning from a detail page is instant. */

import type { Album, Artist, Playlist, Song } from '../api/subsonic';
import type { LibrarySegment } from './ui.svelte';

export type LibrarySort = 'recent' | 'played' | 'most' | 'az' | 'year' | 'duration';

class LibraryDataStore {
  playlists = $state<Playlist[]>([]);
  entries = $state<Record<string, Song[]>>({});
  albums = $state<Album[]>([]);
  albumOffset = $state(0);
  albumsDone = $state(false);
  artists = $state<Artist[]>([]);
  tracks = $state<Song[]>([]);
  trackOffset = $state(0);
  tracksDone = $state(false);
  loaded = $state<Record<LibrarySegment, boolean>>({
    playlists: false,
    albums: false,
    artists: false,
    tracks: false,
  });
  sort = $state<Record<LibrarySegment, LibrarySort>>({
    playlists: 'recent',
    albums: 'recent',
    artists: 'az',
    tracks: 'recent',
  });

  reset(): void {
    this.playlists = [];
    this.entries = {};
    this.albums = [];
    this.albumOffset = 0;
    this.albumsDone = false;
    this.artists = [];
    this.tracks = [];
    this.trackOffset = 0;
    this.tracksDone = false;
    this.loaded = { playlists: false, albums: false, artists: false, tracks: false };
  }
}

export const libraryData = new LibraryDataStore();
