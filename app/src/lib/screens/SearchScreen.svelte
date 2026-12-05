<script lang="ts">
  import { onMount, tick } from 'svelte';
  import { Preferences } from '@capacitor/preferences';
  import type { Playlist, SearchResult } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import { songMenu } from '../stores/song-menu.svelte';
  import { playlistManager } from '../stores/playlist-manager.svelte';
  import { playNext, playSongs } from '../play';
  import { longpress } from '../actions/longpress';
  import { swipe } from '../actions/swipe';
  import { plural } from '../format';
  import { albumArt, artistArt, playlistArt, songArt } from '../api/art';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';

  const RECENT_KEY = 'rp.recentSearches.v1';

  let query = $state('');
  let input = $state<HTMLInputElement | null>(null);
  let result = $state<SearchResult>({});
  let playlists = $state<Playlist[]>([]);
  let recent = $state<string[]>([]);
  let searching = $state(false);
  let searched = $state(false);
  let error = $state('');
  let sequence = 0;

  const artists = $derived(result.artist ?? []);
  const albums = $derived(result.album ?? []);
  const songs = $derived(result.song ?? []);
  const matchedPlaylists = $derived.by(() => {
    const q = query.trim().toLowerCase();
    if (!q) return [];
    return playlists.filter((p) => p.name.toLowerCase().includes(q)).slice(0, 6);
  });
  const activeQuery = $derived(query.trim());
  const empty = $derived(
    searched && !searching && !error && !artists.length && !albums.length && !songs.length && !matchedPlaylists.length,
  );
  const top = $derived.by(() => {
    if (albums.length) return { type: 'album' as const, album: albums[0] };
    if (artists.length) return { type: 'artist' as const, artist: artists[0] };
    if (matchedPlaylists.length) return { type: 'playlist' as const, playlist: matchedPlaylists[0] };
    if (songs.length) return { type: 'song' as const, song: songs[0], index: 0 };
    return null;
  });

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
    {#if top?.type === 'album'}
      <button class="topcard" aria-label={`Top result: ${top.album.name}`} onclick={() => openAlbum(top.album.id)}>
        <Cover url={albumArt(top.album, 240)} alt="" />
        <span class="topcard-info">
          <span class="eyebrow">Top result · Album</span>
          <span class="top-name">{top.album.name}</span>
          <span class="top-sub">{top.album.artist ?? 'Unknown artist'} · {top.album.year ?? ''} · {top.album.songCount ?? 0} tracks</span>
        </span>
      </button>
    {:else if top?.type === 'artist'}
      <button class="topcard" aria-label={`Top result: ${top.artist.name}`} onclick={() => openArtist(top.artist.id)}>
        <Cover url={artistArt(top.artist, 240)} alt="" className="node-cover" />
        <span class="topcard-info">
          <span class="eyebrow">Top result · Artist</span>
          <span class="top-name">{top.artist.name}</span>
          <span class="top-sub">{top.artist.albumCount ?? 0} {plural(top.artist.albumCount ?? 0, 'album')}</span>
        </span>
      </button>
    {:else if top?.type === 'playlist'}
      <button class="topcard" aria-label={`Top result: playlist ${top.playlist.name}`} onclick={() => openPlaylist(top.playlist.id)}>
        <Cover url={playlistArt(top.playlist, 240)} alt="" />
        <span class="topcard-info">
          <span class="eyebrow">Top result · Playlist</span>
          <span class="top-name">{top.playlist.name}</span>
          <span class="top-sub">{top.playlist.songCount ?? 0} tracks</span>
        </span>
      </button>
    {:else if top?.type === 'song'}
      <button
        class="topcard"
        aria-label={`Top result: play ${top.song.title}`}
        use:longpress={{ onLongPress: (_source, point) => songMenu.open(top.song, point) }}
        use:swipe={{
          onRight: () => void playNext([top.song], { type: 'search', name: query }),
          onLeft: () => playlistManager.open(top.song),
        }}
        onclick={() => play(top.index)}
      >
        <Cover url={songArt(top.song, 240)} alt="" />
        <span class="topcard-info">
          <span class="eyebrow">Top result · Song</span>
          <span class="top-name">{top.song.title}</span>
          <span class="top-sub">{top.song.artist ?? ''} · {top.song.album ?? ''}</span>
        </span>
      </button>
    {/if}

    {#if songs.length}
      <div class="sec-head"><h2 class="h2">Songs</h2><span class="mini-note">{songs.length}</span></div>
      <div class="list">
        {#each songs as song, i (song.id)}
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
    {/if}

    {#if albums.length}
      <div class="sec-head"><h2 class="h2">Albums</h2><span class="mini-note">{albums.length}</span></div>
      <div class="list">
        {#each albums as album, i (album.id)}
          <button class="sres stagger-item" style:--stagger={i < 12 ? i : 0} aria-label={`Open ${album.name}`} onclick={() => openAlbum(album.id)}>
            <Cover url={albumArt(album, 120)} alt="" />
            <span class="sres-main">
              <span class="lname">{album.name}</span>
              <span class="lsub">{album.artist ?? 'Unknown artist'} · {album.year ?? ''}</span>
            </span>
            <span class="sres-go"><Icon name="chevronRight" size={20} /></span>
          </button>
        {/each}
      </div>
    {/if}

    {#if artists.length}
      <div class="sec-head"><h2 class="h2">Artists</h2><span class="mini-note">{artists.length}</span></div>
      <div class="list">
        {#each artists as artist, i (artist.id)}
          <button class="sres stagger-item" style:--stagger={i < 12 ? i : 0} aria-label={`Open ${artist.name}`} onclick={() => openArtist(artist.id)}>
            <Cover url={artistArt(artist, 120)} alt="" className="node-cover" />
            <span class="sres-main">
              <span class="lname">{artist.name}</span>
              <span class="lsub">Artist · {artist.albumCount ?? 0} {plural(artist.albumCount ?? 0, 'album')}</span>
            </span>
            <span class="badge">Artist</span>
          </button>
        {/each}
      </div>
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
