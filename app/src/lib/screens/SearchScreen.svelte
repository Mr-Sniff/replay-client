<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Preferences } from '@capacitor/preferences';
  import type { Album, Artist, Playlist, SearchResult, Song } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import { songMenu } from '../stores/song-menu.svelte';
  import { playlistManager } from '../stores/playlist-manager.svelte';
  import { toast } from '../stores/toast.svelte';
  import { playNext, playSongs } from '../play';
  import { longpress } from '../actions/longpress';
  import { swipe } from '../actions/swipe';
  import { plural } from '../format';
  import { albumArt, artistArt, playlistArt, songArt } from '../api/art';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';

  type TopResult =
    | { type: 'artist'; artist: Artist }
    | { type: 'album'; album: Album }
    | { type: 'song'; song: Song; index: number }
    | { type: 'playlist'; playlist: Playlist };

  const RECENT_KEY = 'rp.recentSearches.v1';
  const SONG_LIMIT = 5;

  let query = $state('');
  let input = $state<HTMLInputElement | null>(null);
  let result = $state<SearchResult>({});
  let playlists = $state<Playlist[]>([]);
  let recent = $state<string[]>([]);
  let searching = $state(false);
  let searched = $state(false);
  let error = $state('');
  let showAllSongs = $state(false);
  let topPlaying = $state(false);
  let sequence = 0;

  const artists = $derived(result.artist ?? []);
  const albums = $derived(result.album ?? []);
  const songs = $derived(result.song ?? []);
  const visibleSongs = $derived(showAllSongs ? songs : songs.slice(0, SONG_LIMIT));
  const matchedPlaylists = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return playlists.filter((p) => p.name.toLowerCase().includes(q)).slice(0, 6);
  });
  const activeQuery = $derived(query.trim());
  const empty = $derived(
    searched && !searching && !error && !artists.length && !albums.length && !songs.length && !matchedPlaylists.length,
  );

  function normalizeText(value: string | undefined): string {
    return (value ?? '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .trim();
  }

  /** 2 for an exact name, 1 for a prefix, 0 otherwise. */
  function nameRank(value: string | undefined, q: string): number {
    const name = normalizeText(value);
    if (!name || !q) return 0;
    if (name === q) return 2;
    if (name.startsWith(q)) return 1;
    return 0;
  }

  function bestByName<T extends { name: string }>(items: T[], q: string): T | null {
    let best: T | null = null;
    let bestRank = 0;
    for (const item of items) {
      const rank = nameRank(item.name, q);
      if (rank > bestRank) {
        best = item;
        bestRank = rank;
      }
    }
    return best;
  }

  /** Exact/prefix artist first, then exact/prefix album, then the top song and playlist. */
  const top: TopResult | null = $derived.by((): TopResult | null => {
    const q = normalizeText(activeQuery);
    if (!q) return null;
    const artist = bestByName(artists, q);
    if (artist) return { type: 'artist', artist };
    const album = bestByName(albums, q);
    if (album) return { type: 'album', album };
    if (songs.length) return { type: 'song', song: songs[0], index: 0 };
    if (matchedPlaylists.length) return { type: 'playlist', playlist: matchedPlaylists[0] };
    return null;
  });

  // The Top result isn't repeated in the rows below it.
  const otherArtists = $derived(
    top?.type === 'artist' ? artists.filter((a) => a.id !== top.artist.id) : artists,
  );
  const otherAlbums = $derived(
    top?.type === 'album' ? albums.filter((a) => a.id !== top.album.id) : albums,
  );

  onMount(() => {
    void loadRecent();
    void loadPlaylists();
    void tick().then(() => input?.focus({ preventScroll: true }));
    return () => {
      sequence += 1;
    };
  });

  $effect(() => {
    const q = query.trim();
    const mine = ++sequence;
    showAllSongs = false;
    if (!q) {
      result = {};
      searching = false;
      searched = false;
      error = '';
      return;
    }
    searching = true;
    const timer = setTimeout(() => void run(q, mine), 250);
    return () => clearTimeout(timer);
  });

  async function loadRecent(): Promise<void> {
    try {
      const { value } = await Preferences.get({ key: RECENT_KEY });
      if (value) {
        const parsed = JSON.parse(value) as unknown;
        if (Array.isArray(parsed)) recent = parsed.filter((x): x is string => typeof x === 'string');
      }
    } catch {
      // start empty
    }
  }

  async function loadPlaylists(): Promise<void> {
    try {
      playlists = await auth.require().getPlaylists();
    } catch {
      playlists = [];
    }
  }

  async function run(q: string, mine: number): Promise<void> {
    try {
      const found = await auth.require().search3(q, {
        artistCount: 8,
        albumCount: 12,
        songCount: 30,
      });
      if (mine !== sequence) return;
      result = found;
      searched = true;
      error = '';
    } catch (err) {
      if (mine !== sequence) return;
      error = friendlyError(err);
    } finally {
      if (mine === sequence) searching = false;
    }
  }

  async function remember(raw: string): Promise<void> {
    const q = raw.trim();
    if (!q) return;
    const lower = q.toLowerCase();
    recent = [q, ...recent.filter((x) => x.toLowerCase() !== lower)].slice(0, 6);
    try {
      await Preferences.set({ key: RECENT_KEY, value: JSON.stringify(recent) });
    } catch {
      // best effort
    }
  }

  function useRecent(q: string): void {
    query = q;
    void remember(q);
    void tick().then(() => input?.focus({ preventScroll: true }));
  }

  function clear(): void {
    query = '';
    result = {};
    searched = false;
    showAllSongs = false;
    void tick().then(() => input?.focus({ preventScroll: true }));
  }

  function key(event: KeyboardEvent): void {
    if (event.key === 'Enter') {
      event.preventDefault();
      void remember(query);
    }
  }

  function openAlbum(id: string): void {
    void remember(query);
    ui.openAlbum(id);
  }

  function openArtist(id: string): void {
    void remember(query);
    ui.openArtist(id);
  }

  function openPlaylist(id: string): void {
    void remember(query);
    ui.openPlaylist(id);
  }

  function play(index: number): void {
    void remember(query);
    void playSongs(songs, index, { context: { type: 'search', name: query } });
  }

  /** Every song of an album, fetching the album when the search result carries no tracks. */
  async function songsOfAlbum(album: Album): Promise<Song[]> {
    if (album.song?.length) return album.song;
    const full = await auth.require().getAlbum(album.id);
    return full.song ?? [];
  }

  /** Every song of an artist, album by album (search results usually omit the tracks). */
  async function songsOfArtist(artist: Artist): Promise<Song[]> {
    const client = auth.require();
    const full = await client.getArtist(artist.id);
    const lists = await Promise.all(
      (full.album ?? []).map(async (album) =>
        album.song?.length ? album.song : ((await client.getAlbum(album.id)).song ?? []),
      ),
    );
    return lists.flat();
  }

  /** The quick Play button on the Top result card. */
  async function playTop(): Promise<void> {
    const entry = top;
    if (!entry || topPlaying) return;
    if (entry.type === 'song') {
      play(entry.index);
      return;
    }
    topPlaying = true;
    try {
      let list: Song[] = [];
      if (entry.type === 'album') {
        list = await songsOfAlbum(entry.album);
        if (list.length) {
          await remember(query);
          await playSongs(list, 0, {
            context: { type: 'album', id: entry.album.id, name: entry.album.name },
          });
        }
      } else if (entry.type === 'artist') {
        list = await songsOfArtist(entry.artist);
        if (list.length) {
          await remember(query);
          await playSongs(list, 0, {
            context: { type: 'artist', id: entry.artist.id, name: entry.artist.name },
          });
        }
      } else {
        const full = await auth.require().getPlaylist(entry.playlist.id);
        list = full.entry ?? [];
        if (list.length) {
          await remember(query);
          await playSongs(list, 0, {
            context: { type: 'playlist', id: entry.playlist.id, name: entry.playlist.name },
          });
        }
      }
      if (!list.length) toast.show('Nothing to play here.');
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      topPlaying = false;
    }
  }
</script>

<main class="screen active">
  <header class="shead search-head">
    <span class="eyebrow">Your music</span>
    <h1 class="h1">Search</h1>
  </header>

  <div class="search-bar">
    <Icon name="search" size={22} />
    <input
      bind:this={input}
      class="search-input"
      type="search"
      autocomplete="off"
      spellcheck="false"
      autocapitalize="none"
      placeholder="Songs, albums, artists, playlists"
      bind:value={query}
      aria-label="Search your music"
      onkeydown={key}
    />
    {#if query}
      <button class="search-clear" aria-label="Clear search" onclick={clear}>
        <Icon name="x" size={20} />
      </button>
    {/if}
  </div>

  {#if searching}
    <div class="loading-row"><span class="spinner"></span> Searching…</div>
  {/if}
  {#if error}
    <div class="error-box">{error}</div>
  {/if}

  {#if !activeQuery}
    <p class="search-hint">Recent searches</p>
    {#if recent.length}
      <div class="chips wrap">
        {#each recent as q (q)}
          <button class="chip" onclick={() => useRecent(q)}>{q}</button>
        {/each}
      </div>
    {:else}
      <p class="search-hint">Nothing here yet. Search an artist, an album, or a playlist name.</p>
    {/if}
    <p class="search-hint">Search albums, artists, playlists and every track in your library.</p>
  {:else if empty}
    <div class="search-empty">
      <Icon name="search" size={24} />
      <p>No matches for “{activeQuery}”. Try an artist, an album, or a playlist name.</p>
    </div>
  {:else}
    {#if top}
      <div class="sec-head"><h2 class="h2">Top result</h2></div>
      <div class="topcard">
        {#if top.type === 'artist'}
          <button class="topcard-main" aria-label={`Open ${top.artist.name}`} onclick={() => openArtist(top.artist.id)}>
            <Cover url={artistArt(top.artist, 320)} alt="" className="node-cover" />
            <span class="topcard-info">
              <span class="eyebrow">Artist</span>
              <span class="top-name">{top.artist.name}</span>
              <span class="top-sub">{top.artist.albumCount ?? 0} {plural(top.artist.albumCount ?? 0, 'album')}</span>
            </span>
          </button>
          <button class="topcard-play" aria-label={`Play ${top.artist.name}`} disabled={topPlaying} onclick={playTop}>
            {#if topPlaying}<span class="spinner"></span>{:else}<Icon name="play" size={20} />{/if}
          </button>
        {:else if top.type === 'album'}
          <button class="topcard-main" aria-label={`Open ${top.album.name}`} onclick={() => openAlbum(top.album.id)}>
            <Cover url={albumArt(top.album, 320)} alt="" />
            <span class="topcard-info">
              <span class="eyebrow">Album</span>
              <span class="top-name">{top.album.name}</span>
              <span class="top-sub">{top.album.artist ?? 'Unknown artist'} · {top.album.year ?? ''} · {top.album.songCount ?? 0} tracks</span>
            </span>
          </button>
          <button class="topcard-play" aria-label={`Play ${top.album.name}`} disabled={topPlaying} onclick={playTop}>
            {#if topPlaying}<span class="spinner"></span>{:else}<Icon name="play" size={20} />{/if}
          </button>
        {:else if top.type === 'playlist'}
          <button class="topcard-main" aria-label={`Open playlist ${top.playlist.name}`} onclick={() => openPlaylist(top.playlist.id)}>
            <Cover url={playlistArt(top.playlist, 320)} alt="" />
            <span class="topcard-info">
              <span class="eyebrow">Playlist</span>
              <span class="top-name">{top.playlist.name}</span>
              <span class="top-sub">{top.playlist.songCount ?? 0} tracks</span>
            </span>
          </button>
          <button class="topcard-play" aria-label={`Play ${top.playlist.name}`} disabled={topPlaying} onclick={playTop}>
            {#if topPlaying}<span class="spinner"></span>{:else}<Icon name="play" size={20} />{/if}
          </button>
        {:else if top.type === 'song'}
          <button
            class="topcard-main"
            aria-label={`Top result: play ${top.song.title}`}
            use:longpress={{ onLongPress: (_source, point) => songMenu.open(top.song, point) }}
            use:swipe={{
              onRight: () => void playNext([top.song], { type: 'search', name: query }),
              onLeft: () => playlistManager.open(top.song),
            }}
            onclick={() => play(top.index)}
          >
            <Cover url={songArt(top.song, 320)} alt="" />
            <span class="topcard-info">
              <span class="eyebrow">Song</span>
              <span class="top-name">{top.song.title}</span>
              <span class="top-sub">{top.song.artist ?? ''} · {top.song.album ?? ''}</span>
            </span>
          </button>
          <button class="topcard-play" aria-label={`Play ${top.song.title}`} onclick={() => play(top.index)}>
            <Icon name="play" size={20} />
          </button>
        {/if}
      </div>
    {/if}

    {#if otherArtists.length}
      <div class="sec-head"><h2 class="h2">Artists</h2><span class="mini-note">{otherArtists.length}</span></div>
      <div class="hrow search-row artists">
        {#each otherArtists as artist, i (artist.id)}
          <button
            class="tile artist-tile stagger-item"
            style:--stagger={i < 12 ? i : 0}
            aria-label={`Open ${artist.name}`}
            onclick={() => openArtist(artist.id)}
          >
            <Cover url={artistArt(artist, 240)} alt="" className="node-cover" />
            <span class="tile-title">{artist.name}</span>
            <span class="tile-artist">Artist · {artist.albumCount ?? 0} {plural(artist.albumCount ?? 0, 'album')}</span>
          </button>
        {/each}
      </div>
    {/if}

    {#if otherAlbums.length}
      <div class="sec-head"><h2 class="h2">Albums</h2><span class="mini-note">{otherAlbums.length}</span></div>
      <div class="hrow search-row albums">
        {#each otherAlbums as album, i (album.id)}
          <button
            class="tile stagger-item"
            style:--stagger={i < 12 ? i : 0}
            aria-label={`Open ${album.name}`}
            onclick={() => openAlbum(album.id)}
          >
            <Cover url={albumArt(album, 240)} alt="" />
            <span class="tile-title">{album.name}</span>
            <span class="tile-artist">{album.artist ?? 'Unknown artist'} · {album.year ?? ''}</span>
          </button>
        {/each}
      </div>
    {/if}

    {#if songs.length}
      <div class="sec-head">
        <h2 class="h2">Songs</h2>
        <span class="mini-note">{songs.length}</span>
      </div>
      <div class="list search-songs">
        {#each visibleSongs as song, i (song.id)}
          <button
            class="sres stagger-item"
            style:--stagger={i < 12 ? i : 0}
            aria-label={`Play ${song.title}`}
            use:longpress={{ onLongPress: (_source, point) => songMenu.open(song, point) }}
            use:swipe={{
              onRight: () => void playNext([song], { type: 'search', name: query }),
              onLeft: () => playlistManager.open(song),
            }}
            onclick={() => play(i)}
          >
            <Cover url={songArt(song, 120)} alt="" />
            <span class="sres-main">
              <span class="lname">{song.title}</span>
              <span class="lsub">{song.artist ?? ''} · {song.album ?? ''}</span>
            </span>
            <span class="sres-go">{song.duration ? `${Math.floor(song.duration / 60)}:${String(song.duration % 60).padStart(2, '0')}` : ''}</span>
          </button>
        {/each}
      </div>
      {#if songs.length > SONG_LIMIT && !showAllSongs}
        <button class="show-all" onclick={() => (showAllSongs = true)}>
          Show all {songs.length} songs
          <Icon name="chevronDown" size={18} />
        </button>
      {/if}
    {/if}

    {#if matchedPlaylists.length}
      <div class="sec-head"><h2 class="h2">Playlists</h2><span class="mini-note">{matchedPlaylists.length}</span></div>
      <div class="list">
        {#each matchedPlaylists as playlist, i (playlist.id)}
          <button class="sres stagger-item" style:--stagger={i < 12 ? i : 0} aria-label={`Open playlist ${playlist.name}`} onclick={() => openPlaylist(playlist.id)}>
            <Cover url={playlistArt(playlist, 120)} alt="" />
            <span class="sres-main">
              <span class="lname">{playlist.name}</span>
              <span class="lsub">{playlist.songCount ?? 0} tracks</span>
            </span>
            <span class="sres-go"><Icon name="chevronRight" size={20} /></span>
          </button>
        {/each}
      </div>
    {/if}
  {/if}
</main>
