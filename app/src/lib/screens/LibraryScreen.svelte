<script lang="ts">
  import { onMount } from 'svelte';
  import type { Album, Artist, Playlist, Song, Subsonic } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { player } from '../stores/player.svelte';
  import { plays } from '../stores/plays.svelte';
  import { ui, type LibrarySegment } from '../stores/ui.svelte';
  import { libraryData, type LibrarySort } from '../stores/library-data.svelte';
  import { toast } from '../stores/toast.svelte';
  import { albumArt, artistArt, playlistCoverUrls } from '../api/art';
  import { plural } from '../format';
  import { playSongs } from '../play';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';
  import Segmented from '../components/Segmented.svelte';
  import TrackRow from '../components/TrackRow.svelte';
  import Sheet from '../components/Sheet.svelte';

  type SortKey = LibrarySort;

  const SEGMENTS: { value: LibrarySegment; label: string }[] = [
    { value: 'playlists', label: 'Playlists' },
    { value: 'albums', label: 'Albums' },
    { value: 'artists', label: 'Artists' },
    { value: 'tracks', label: 'Tracks' },
  ];
  const SORT_OPTIONS: Record<LibrarySegment, SortKey[]> = {
    playlists: ['recent', 'played', 'most', 'az'],
    albums: ['recent', 'played', 'most', 'az', 'year'],
    artists: ['recent', 'played', 'most', 'az'],
    tracks: ['recent', 'played', 'most', 'az', 'duration'],
  };
  const SORT_LABEL: Record<SortKey, string> = {
    recent: 'Recently added',
    played: 'Recently played',
    most: 'Most played',
    az: 'A–Z',
    year: 'Year',
    duration: 'Duration',
  };
  const PAGE_ALBUMS = 60;
  const PAGE_TRACKS = 100;
  /** Full playlist song lists are heavy: fetch a few at a time so the list fills in gradually. */
  const PLAYLIST_CONCURRENCY = 4;

  /**
   * Compact per-playlist cache: only what the list needs (track ids for stats, durations for the
   * total, and the first four distinct covers). Full playlists can overflow localStorage.
   */
  interface PlaylistSummary {
    /** Playlist `changed` timestamp; a mismatch means these cached songs are stale. */
    changed?: string;
    songs: { id: string; duration?: number }[];
    covers: { id: string; coverArt?: string; albumId?: string }[];
  }

  interface SortRow<T> {
    name: string;
    added: string;
    ms: number;
    plays: number;
    last: number;
    year?: number;
    duration?: number;
    item: T;
  }

  let screen = $state<HTMLElement | null>(null);
  let loading = $state(false);
  let loadingMore = $state(false);
  let error = $state('');
  let sortOpen = $state(false);

  const segment = $derived(ui.librarySegment);
  const all = $derived(plays.merged(player.currentPlay));
  const playlists = $derived(libraryData.playlists);
  const entries = $derived(libraryData.entries);
  const albums = $derived(libraryData.albums);
  const artists = $derived(libraryData.artists);
  const tracks = $derived(libraryData.tracks);
  const loaded = $derived(libraryData.loaded);
  const sort = $derived(libraryData.sort);
  const contentKey = $derived(`${segment}:${sort[segment]}:${loading ? 'loading' : 'ready'}`);

  onMount(() => {
    void plays.init();
    if (screen) screen.scrollTop = ui.libraryScroll;
    return () => {
      if (screen) ui.libraryScroll = screen.scrollTop;
    };
  });

  $effect(() => {
    const seg = segment;
    if (!loaded[seg]) void loadSegment(seg);
  });

  function rememberScroll(): void {
    if (screen) ui.libraryScroll = screen.scrollTop;
  }

  function statsOf(match: (play: import('../native/player').PlayEvent) => boolean): {
    ms: number;
    plays: number;
    last: number;
  } {
    let ms = 0;
    let count = 0;
    let last = 0;
    for (const play of all) {
      if (!match(play)) continue;
      ms += play.msPlayed;
      count++;
      const at = new Date(play.start).getTime();
      if (at > last) last = at;
    }
    return { ms, plays: count, last };
  }

  function sortRows<T>(rows: SortRow<T>[], key: SortKey): SortRow<T>[] {
    const copy = rows.slice();
    const byName = (a: SortRow<T>, b: SortRow<T>) => a.name.localeCompare(b.name, 'en');
    if (key === 'az') copy.sort(byName);
    else if (key === 'year') copy.sort((a, b) => (b.year ?? 0) - (a.year ?? 0) || byName(a, b));
    else if (key === 'duration') copy.sort((a, b) => (a.duration ?? 0) - (b.duration ?? 0) || byName(a, b));
    else if (key === 'recent') copy.sort((a, b) => (b.added || '').localeCompare(a.added || '') || byName(a, b));
    else if (key === 'played') copy.sort((a, b) => b.last - a.last || byName(a, b));
    else copy.sort((a, b) => b.ms - a.ms || byName(a, b));
    return copy;
  }

  const playlistRows = $derived.by(() => {
    const rows: SortRow<Playlist>[] = playlists.map((playlist) => {
      const ids = new Set((entries[playlist.id] ?? []).map((song) => song.id));
      const stats = ids.size
        ? statsOf((play) => ids.has(play.track.navidromeId))
        : { ms: 0, plays: 0, last: 0 };
      return {
        name: playlist.name,
        added: playlist.changed ?? playlist.created ?? '',
        ms: stats.ms,
        plays: stats.plays,
        last: stats.last,
        item: playlist,
      };
    });
    return sortRows(rows, sort.playlists);
  });

  const albumRows = $derived.by(() => {
    const rows: SortRow<Album>[] = albums.map((album) => {
      const stats = statsOf(
        (play) => play.track.album === album.name && play.track.artist === (album.artist ?? ''),
      );
      return {
        name: album.name,
        added: album.created ?? '',
        ms: stats.ms,
        plays: stats.plays,
        last: stats.last,
        year: album.year,
        item: album,
      };
    });
    return sortRows(rows, sort.albums);
  });

  const artistRows = $derived.by(() => {
    const rows: SortRow<Artist>[] = artists.map((artist) => {
      const stats = statsOf((play) => play.track.artist === artist.name);
      return {
        name: artist.name,
        added: '',
        ms: stats.ms,
        plays: stats.plays,
        last: stats.last,
        item: artist,
      };
    });
    return sortRows(rows, sort.artists);
  });

  const trackRows = $derived.by(() => {
    const rows: SortRow<Song>[] = tracks.map((song) => {
      const stats = statsOf(
        (play) =>
          play.track.navidromeId === song.id ||
          (play.track.title === song.title && play.track.artist === (song.artist ?? '')),
      );
      return {
        name: song.title,
        added: song.created ?? '',
        ms: stats.ms,
        plays: stats.plays,
        last: stats.last,
        duration: (song.duration ?? 0) * 1000,
        item: song,
      };
    });
    return sortRows(rows, sort.tracks);
  });

  const summary = $derived.by(() => {
    const parts = [`${playlists.length} ${plural(playlists.length, 'playlist')}`];
    if (albums.length) parts.push(`${albums.length} ${plural(albums.length, 'album')}`);
    if (artists.length) parts.push(`${artists.length} ${plural(artists.length, 'artist')}`);
    if (tracks.length) parts.push(`${tracks.length} ${plural(tracks.length, 'track')}`);
    return parts.join(' · ');
  });

  const countLabel = $derived.by(() => {
    if (segment === 'playlists') return `${playlists.length} playlists`;
    if (segment === 'albums') return `${albums.length}${libraryData.albumsDone ? '' : '+'} albums`;
    if (segment === 'artists') return `${artists.length} artists`;
    return `${tracks.length}${libraryData.tracksDone ? '' : '+'} tracks`;
  });

  function markLoaded(seg: LibrarySegment): void {
    libraryData.loaded = { ...libraryData.loaded, [seg]: true };
  }

  /** Minimal Song-shaped entries from a playlist summary (Song requires only id and title). */
  function songsFromSummary(summary: PlaylistSummary): Song[] {
    return summary.songs.map((song, i) => {
      const cover = summary.covers[Math.min(i, summary.covers.length - 1)];
      return {
        id: song.id,
        title: '',
        duration: song.duration,
        // Every entry shares one of the four summary covers, so the collage never falls back to a
        // song id and paints an unrelated cover.
        coverArt: cover?.coverArt ?? cover?.id,
        albumId: cover?.albumId,
      };
    });
  }

  function summarisePlaylist(playlist: Playlist, songs: Song[]): PlaylistSummary {
    const covers: PlaylistSummary['covers'] = [];
    const seen = new Set<string>();
    for (const song of songs) {
      const id = song.coverArt ?? song.albumId ?? song.id;
      if (seen.has(id)) continue;
      seen.add(id);
      covers.push({ id, coverArt: song.coverArt, albumId: song.albumId });
      if (covers.length === 4) break;
    }
    return {
      changed: playlist.changed,
      songs: songs.map((song) => ({ id: song.id, duration: song.duration })),
      covers,
    };
  }

  /** Fill the segment from the client's last cached copy. Returns false when there is none. */
  function fillFromCache(client: Subsonic, seg: LibrarySegment): boolean {
    if (seg === 'playlists') {
      const list = client.peek<Playlist[]>('playlists');
      if (!list) return false;
      libraryData.playlists = list;
      const map: Record<string, Song[]> = { ...libraryData.entries };
      for (const playlist of list) {
        const summary = client.peek<PlaylistSummary>(`playlistSummary.${playlist.id}`);
        if (summary) map[playlist.id] = songsFromSummary(summary);
      }
      libraryData.entries = map;
    } else if (seg === 'albums') {
      const page = client.peekAlbumList2('alphabeticalByName', { size: PAGE_ALBUMS, offset: 0 });
      if (!page) return false;
      libraryData.albums = page;
      libraryData.albumOffset = page.length;
      libraryData.albumsDone = page.length < PAGE_ALBUMS;
    } else if (seg === 'artists') {
      const list = client.peek<Artist[]>('artists');
      if (!list) return false;
      libraryData.artists = list;
    } else {
      const page = client.peekSearch3('', {
        songCount: PAGE_TRACKS,
        songOffset: 0,
        albumCount: 0,
        artistCount: 0,
      });
      if (!page?.song) return false;
      libraryData.tracks = page.song;
      libraryData.trackOffset = page.song.length;
      libraryData.tracksDone = page.song.length < PAGE_TRACKS;
    }
    markLoaded(seg);
    return true;
  }

  /** Refresh playlist songs in the background, a few at a time, replacing entries as they land. */
  async function hydratePlaylists(client: Subsonic, list: Playlist[]): Promise<void> {
    const map: Record<string, Song[]> = { ...libraryData.entries };
    const pending: Playlist[] = [];
    for (const playlist of list) {
      const summary = client.peek<PlaylistSummary>(`playlistSummary.${playlist.id}`);
      if (summary) map[playlist.id] = songsFromSummary(summary);
      // Same `changed`: the cached summary is current, so there is nothing to fetch.
      if (!summary || summary.changed !== playlist.changed) pending.push(playlist);
    }
    libraryData.entries = map;

    let next = 0;
    const worker = async (): Promise<void> => {
      while (next < pending.length) {
        const playlist = pending[next++];
        try {
          const full = await client.getPlaylist(playlist.id);
          const songs = full.entry ?? [];
          client.remember(`playlistSummary.${playlist.id}`, summarisePlaylist(full, songs));
          libraryData.entries = { ...libraryData.entries, [playlist.id]: songs };
        } catch (err) {
          // One slow or missing playlist must not clear the rest of the list.
          console.warn(`Could not load playlist ${playlist.name}`, err);
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(PLAYLIST_CONCURRENCY, pending.length) }, worker));
  }

  const inFlight = new Set<LibrarySegment>();

  async function loadSegment(seg: LibrarySegment): Promise<void> {
    if (inFlight.has(seg)) return;
    inFlight.add(seg);
    error = '';
    let fromCache = false;
    try {
      const client = auth.require();
      // Paint the last known list right away; the spinner is only for a truly empty screen.
      fromCache = fillFromCache(client, seg);
      if (!fromCache) loading = true;

      if (seg === 'playlists') {
        const list = await client.getPlaylists();
        libraryData.playlists = list;
        // The list is here: stop waiting before the heavy per-playlist songs arrive.
        markLoaded(seg);
        loading = false;
        void hydratePlaylists(client, list);
      } else if (seg === 'albums') {
        const page = await client.getAlbumList2('alphabeticalByName', { size: PAGE_ALBUMS, offset: 0 });
        // A cached page may be on screen; don't drop pages the user loaded in the meantime.
        if (!fromCache || libraryData.albumOffset <= PAGE_ALBUMS) {
          libraryData.albums = page;
          libraryData.albumOffset = page.length;
          libraryData.albumsDone = page.length < PAGE_ALBUMS;
        }
        markLoaded(seg);
      } else if (seg === 'artists') {
        libraryData.artists = await client.getArtists();
        markLoaded(seg);
      } else {
        const page = await client.search3('', {
          songCount: PAGE_TRACKS,
          songOffset: 0,
          albumCount: 0,
          artistCount: 0,
        });
        const songs = page.song ?? [];
        if (!fromCache || libraryData.trackOffset <= PAGE_TRACKS) {
          libraryData.tracks = songs;
          libraryData.trackOffset = songs.length;
          libraryData.tracksDone = songs.length < PAGE_TRACKS;
        }
        markLoaded(seg);
      }
    } catch (err) {
      // With a cached list on screen, a failed refresh keeps the view instead of an error page.
      if (fromCache) console.warn(`Could not refresh ${seg}`, err);
      else error = friendlyError(err);
    } finally {
      inFlight.delete(seg);
      loading = false;
    }
  }

  async function loadMore(): Promise<void> {
    if (loadingMore || loading) return;
    loadingMore = true;
    try {
      const client = auth.require();
      if (segment === 'albums' && !libraryData.albumsDone) {
        const page = await client.getAlbumList2('alphabeticalByName', {
          size: PAGE_ALBUMS,
          offset: libraryData.albumOffset,
        });
        const known = new Set(libraryData.albums.map((album) => album.id));
        const fresh = page.filter((album) => !known.has(album.id));
        libraryData.albums = [...libraryData.albums, ...fresh];
        libraryData.albumOffset += page.length;
        libraryData.albumsDone = page.length < PAGE_ALBUMS || fresh.length === 0;
      } else if (segment === 'tracks' && !libraryData.tracksDone) {
        const page = await client.search3('', {
          songCount: PAGE_TRACKS,
          songOffset: libraryData.trackOffset,
          albumCount: 0,
          artistCount: 0,
        });
        const next = page.song ?? [];
        const known = new Set(libraryData.tracks.map((song) => song.id));
        const fresh = next.filter((song) => !known.has(song.id));
        libraryData.tracks = [...libraryData.tracks, ...fresh];
        libraryData.trackOffset += next.length;
        libraryData.tracksDone = next.length < PAGE_TRACKS || fresh.length === 0;
      }
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      loadingMore = false;
    }
  }

  function playlistTracks(playlist: Playlist): Song[] {
    return entries[playlist.id] ?? [];
  }

  function playlistDuration(playlist: Playlist): number {
    const songs = playlistTracks(playlist);
    if (songs.length) return songs.reduce((sum, song) => sum + (song.duration ?? 0) * 1000, 0);
    return (playlist.duration ?? 0) * 1000;
  }

  function openPlaylist(id: string): void {
    rememberScroll();
    ui.openPlaylist(id);
  }

  function openAlbum(id: string): void {
    rememberScroll();
    ui.openAlbum(id);
  }

  function openArtist(id: string): void {
    rememberScroll();
    ui.openArtist(id);
  }

  function pickSort(key: SortKey): void {
    libraryData.setSort(segment, key);
    sortOpen = false;
  }

  function playTrack(index: number): void {
    // trackRows is sorted by the active sort option; the visible row's index does not map onto
    // the server-order `tracks` array.
    void playSongs(trackRows.map((row) => row.item), index, { context: { type: 'library' } });
  }
</script>

<main class="screen active" bind:this={screen}>
  <header class="shead">
    <span class="eyebrow">Your music</span>
    <h1 class="h1">Library</h1>
    <p class="sub">{summary}</p>
  </header>

  <Segmented
    options={SEGMENTS}
    value={segment}
    label="Library view"
    onchange={(value) => {
      ui.librarySegment = value as LibrarySegment;
      if (screen) screen.scrollTop = 0;
    }}
  />

  <div class="lib-tools">
    <span class="lib-count">{countLabel}</span>
    <button
      class="sort-chip"
      aria-haspopup="dialog"
      aria-expanded={sortOpen}
      aria-label={`Sort: ${SORT_LABEL[sort[segment]]}`}
      onclick={() => (sortOpen = true)}
    >
      <Icon name="sort" size={18} />
      {SORT_LABEL[sort[segment]]}
    </button>
  </div>

  {#if loading}
    <div class="loading-row"><span class="spinner"></span> Loading {segment}…</div>
  {:else if error}
    <div class="error-box">
      {error}
      <button class="text-btn accent" onclick={() => loadSegment(segment)}>Try again</button>
    </div>
  {/if}

  {#key contentKey}
    <div class="lib-body">
      {#if !error && segment === 'playlists'}
        {#if playlistRows.length}
          <div class="grid">
            {#each playlistRows as row, i (row.item.id)}
              {@const playlist = row.item}
              {@const songs = playlistTracks(playlist)}
              <button
                class="gcard stagger-item"
                style:--stagger={i < 12 ? i : 0}
                aria-label={`Playlist ${playlist.name}, ${songs.length || playlist.songCount || 0} tracks`}
                onclick={() => openPlaylist(playlist.id)}
              >
                <Cover urls={playlistCoverUrls(playlist, songs, 300)} alt="" />
                <span class="gcard-title">{playlist.name}</span>
                <span class="gcard-artist">{songs.length || playlist.songCount || 0} tracks</span>
                <span class="gcard-meta">
                  {playlistDuration(playlist) ? `${Math.round(playlistDuration(playlist) / 60000)} min · ` : ''}{row.plays
                    ? `${row.plays} ${plural(row.plays, 'play')}`
                    : 'Not played yet'}
                </span>
              </button>
            {/each}
          </div>
        {:else if !loading}
          <div class="empty">
            <Icon name="library" size={24} />
            <p>No playlists on the server yet.</p>
          </div>
        {/if}
      {:else if !error && segment === 'albums'}
        {#if albumRows.length}
          <div class="grid">
            {#each albumRows as row, i (row.item.id)}
              {@const album = row.item}
              <button
                class="gcard stagger-item"
                style:--stagger={i < 12 ? i : 0}
                aria-label={`${album.name} by ${album.artist ?? ''}`}
                onclick={() => openAlbum(album.id)}
              >
                <Cover url={albumArt(album, 400)} alt="" />
                <span class="gcard-title">{album.name}</span>
                <span class="gcard-artist">{album.artist ?? 'Unknown artist'}</span>
                <span class="gcard-meta">
                  {album.year ? `${album.year} · ` : ''}{album.songCount ?? 0} tracks
                </span>
              </button>
            {/each}
          </div>
          {#if !libraryData.albumsDone}
            <button class="btn ghost wide load-more" onclick={loadMore} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : 'Load more albums'}
            </button>
          {/if}
        {:else if !loading}
          <div class="empty"><Icon name="library" size={24} /><p>No albums yet.</p></div>
        {/if}
      {:else if !error && segment === 'artists'}
        {#if artistRows.length}
          <div class="list">
            {#each artistRows as row, i (row.item.id)}
              {@const artist = row.item}
              <button
                class="artist-row stagger-item"
                style:--stagger={i < 12 ? i : 0}
                aria-label={artist.name}
                onclick={() => openArtist(artist.id)}
              >
                <Cover url={artistArt(artist, 200)} alt="" className="node-cover" />
                <span class="lmain">
                  <span class="lname">{artist.name}</span>
                  <span class="lsub">
                    {artist.albumCount ?? 0} {plural(artist.albumCount ?? 0, 'album')} · {row.plays
                      ? `${row.plays} ${plural(row.plays, 'play')}`
                      : 'Not played yet'}
                  </span>
                </span>
                <span class="sres-go"><Icon name="chevronRight" size={20} /></span>
              </button>
            {/each}
          </div>
        {:else if !loading}
          <div class="empty"><Icon name="user" size={24} /><p>No artists yet.</p></div>
        {/if}
      {:else if !error && segment === 'tracks'}
        {#if trackRows.length}
          <div class="list">
            {#each trackRows as row, i (row.item.id)}
              <TrackRow
                song={row.item}
                index={i}
                art
                showArtist
                stagger={i < 12 ? i : 0}
                onplay={() => playTrack(i)}
              />
            {/each}
          </div>
          {#if !libraryData.tracksDone}
            <button class="btn ghost wide load-more" onclick={loadMore} disabled={loadingMore}>
              {loadingMore ? 'Loading…' : 'Load more tracks'}
            </button>
          {/if}
        {:else if !loading}
          <div class="empty"><Icon name="disc" size={24} /><p>No tracks yet.</p></div>
        {/if}
      {/if}
    </div>
  {/key}
</main>

<Sheet open={sortOpen} title={`Sort ${segment}`} onclose={() => (sortOpen = false)}>
  {#each SORT_OPTIONS[segment] as key (key)}
    <button class="sort-opt" aria-pressed={sort[segment] === key} onclick={() => pickSort(key)}>
      <span>{SORT_LABEL[key]}</span>
      {#if sort[segment] === key}<Icon name="check" size={22} />{/if}
    </button>
  {/each}
</Sheet>
