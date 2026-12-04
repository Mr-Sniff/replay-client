/** Cached library browsing data, so leaving and returning from a detail page is instant. */

import type { Album, Artist, Playlist, Song } from '../api/subsonic';
import type { LibrarySegment } from './ui.svelte';

export type LibrarySort = 'recent' | 'played' | 'most' | 'az' | 'year' | 'duration';

const SORT_KEY = 'rp.librarySort.v1';
const SORTS: LibrarySort[] = ['recent', 'played', 'most', 'az', 'year', 'duration'];

function loadSort(): Record<LibrarySegment, LibrarySort> {
  const sort: Record<LibrarySegment, LibrarySort> = {
    playlists: 'recent',
    albums: 'recent',
    artists: 'az',
    tracks: 'recent',
  };
  try {
    const saved = JSON.parse(localStorage.getItem(SORT_KEY) ?? '{}') as Record<string, unknown>;
    for (const segment of Object.keys(sort) as LibrarySegment[]) {
      const value = saved[segment];
      if (SORTS.includes(value as LibrarySort)) sort[segment] = value as LibrarySort;
    }
  } catch {
    // corrupt or unavailable: defaults
  }
  return sort;
}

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
  /** Sort per segment; remembered across restarts (see `setSort`). */
  sort = $state<Record<LibrarySegment, LibrarySort>>(loadSort());

  setSort(segment: LibrarySegment, key: LibrarySort): void {
    this.sort = { ...this.sort, [segment]: key };
    try {
      localStorage.setItem(SORT_KEY, JSON.stringify(this.sort));
    } catch {
      // storage unavailable: the choice lasts for this session only
    }
  }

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
