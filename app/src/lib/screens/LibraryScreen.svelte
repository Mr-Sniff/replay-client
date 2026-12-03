<script lang="ts">
  import type { Album, Artist, Playlist, Song } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { library } from '../stores/library.svelte';
  import { ui } from '../stores/ui.svelte';
  import { downloads, downloadCover } from '../stores/downloads.svelte';
  import { toast } from '../stores/toast.svelte';
  import { ReplayPlayer } from '../native/player';
  import { formatBytes, humanDuration, plural } from '../format';
  import { playSongs, removeDownloads } from '../play';
  import Segmented from '../components/Segmented.svelte';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';
  import TrackRow from '../components/TrackRow.svelte';
  import AlbumCard from '../components/AlbumCard.svelte';

  type Segment = 'artists' | 'albums' | 'playlists' | 'starred' | 'downloads';

  const SEGMENTS: { value: Segment; label: string }[] = [
    { value: 'artists', label: 'Artists' },
    { value: 'albums', label: 'Albums' },
    { value: 'playlists', label: 'Playlists' },
    { value: 'starred', label: 'Starred' },
    { value: 'downloads', label: 'Downloads' },
  ];

  let artists = $state<Artist[]>([]);
  let albums = $state<Album[]>([]);
  let playlists = $state<Playlist[]>([]);
  let starred = $state<{ artist: Artist[]; album: Album[]; song: Song[] }>({
    artist: [],
    album: [],
    song: [],
  });
  let loaded = $state<Record<string, boolean>>({});
  let loading = $state(false);
  let error = $state('');
  let albumOffset = $state(0);
  let albumsDone = $state(false);
  let loadingMore = $state(false);
  let newName = $state('');
  let creating = $state(false);

  const segment = $derived(ui.librarySegment);

  $effect(() => {
    const seg = segment;
    if (!loaded[seg]) void loadSegment(seg);
  });

  let seenStarRev = 0;
  $effect(() => {
    const rev = library.rev;
    if (rev === seenStarRev) return;
    seenStarRev = rev;
    if (loaded.starred) loaded = { ...loaded, starred: false };
  });

  function coverOf(id: string | undefined, size = 200): string {
    return id && auth.client ? auth.client.getCoverArt(id, size) : '';
  }

  async function loadSegment(seg: Segment): Promise<void> {
    loading = true;
    error = '';
    try {
      const client = auth.require();
      if (seg === 'artists') {
        artists = await client.getArtists();
      } else if (seg === 'albums') {
        const page = await client.getAlbumList2('alphabeticalByName', { size: 40, offset: 0 });
        albums = page;
        albumOffset = page.length;
        albumsDone = page.length < 40;
      } else if (seg === 'playlists') {
        playlists = await client.getPlaylists();
      } else if (seg === 'starred') {
        starred = await client.getStarred2();
      } else if (seg === 'downloads') {
        await downloads.refresh();
      }
      loaded = { ...loaded, [seg]: true };
    } catch (err) {
      error = friendlyError(err);
    } finally {
      loading = false;
    }
  }

  async function loadMoreAlbums(): Promise<void> {
    if (loadingMore || albumsDone) return;
    loadingMore = true;
    try {
      const page = await auth
        .require()
        .getAlbumList2('alphabeticalByName', { size: 40, offset: albumOffset });
      albums = [...albums, ...page];
      albumOffset += page.length;
      albumsDone = page.length < 40;
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      loadingMore = false;
    }
  }

  async function createPlaylist(): Promise<void> {
    const name = newName.trim();
    if (!name || creating) return;
    creating = true;
    try {
      await auth.require().createPlaylist(name, []);
      newName = '';
      playlists = await auth.require().getPlaylists();
      toast.show(`Created ${name}`);
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      creating = false;
    }
  }

  async function deleteGroup(ids: string[], name: string): Promise<void> {
    if (!confirm(`Delete the downloaded files for ${name}?`)) return;
    await removeDownloads(ids);
    toast.show('Downloads deleted');
  }

  async function playDownloaded(items: import('../native/player').TrackItem[]): Promise<void> {
    try {
      await ReplayPlayer.setQueue({ items, startIndex: 0, reason: 'clickrow' });
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }
</script>

<main class="screen">
  <header class="hero compact">
    <p class="kicker">Library</p>
    <h1 class="hero-title">Everything.</h1>
  </header>

  <div class="page-body">
    <Segmented
      options={SEGMENTS}
      value={segment}
      onchange={(value) => (ui.librarySegment = value)}
    />

    {#if loading}
      <div class="loading-row"><span class="spinner"></span> Loading {segment}…</div>
    {:else if error}
      <div class="error-box">
        {error}
        <button class="text-btn accent" onclick={() => loadSegment(segment)}>Try again</button>
      </div>
    {/if}

    {#if segment === 'artists' && !error}
      <div class="list">
        {#each artists as artist (artist.id)}
          <button class="list-row" onclick={() => ui.openArtist(artist.id)}>
            <Cover url={coverOf(artist.coverArt ?? artist.id)} alt="" className="row-cover round" />
            <span class="row-main">
              <span class="row-title">{artist.name}</span>
              <span class="row-sub">
                {artist.albumCount ?? 0} {plural(artist.albumCount ?? 0, 'album')}
              </span>
            </span>
            <Icon name="chevronRight" size={15} />
          </button>
        {/each}
        {#if !loading && artists.length === 0}
          <p class="muted-line">No artists yet.</p>
        {/if}
      </div>
    {/if}

    {#if segment === 'albums' && !error}
      <div class="album-grid">
        {#each albums as album (album.id)}
          <AlbumCard {album} />
        {/each}
      </div>
      {#if !albumsDone}
        <button class="btn ghost wide" onclick={loadMoreAlbums} disabled={loadingMore}>
          {loadingMore ? 'Loading…' : 'Load more albums'}
        </button>
      {/if}
    {/if}

    {#if segment === 'playlists' && !error}
      <div class="inline-form create-row">
        <input
          class="input"
          placeholder="New playlist"
          bind:value={newName}
          onkeydown={(e) => {
            if (e.key === 'Enter') void createPlaylist();
          }}
        />
        <button class="btn small" disabled={!newName.trim() || creating} onclick={createPlaylist}>
          Create
        </button>
      </div>
      <div class="list">
        {#each playlists as playlist (playlist.id)}
          <button class="list-row" onclick={() => ui.openPlaylist(playlist.id)}>
            <Cover url={coverOf(playlist.coverArt ?? playlist.id)} alt="" className="row-cover" />
            <span class="row-main">
              <span class="row-title">{playlist.name}</span>
              <span class="row-sub">
                {playlist.songCount ?? 0} {plural(playlist.songCount ?? 0, 'song')} ·{' '}
                {humanDuration((playlist.duration ?? 0) * 1000)}
              </span>
            </span>
            <Icon name="chevronRight" size={15} />
          </button>
        {/each}
        {#if playlists.length === 0}
          <p class="muted-line">No playlists yet. Name one above and it appears here.</p>
        {/if}
      </div>
    {/if}

    {#if segment === 'starred' && !error}
      {#if starred.artist.length}
        <h2 class="sub-head">Artists</h2>
        <div class="list">
          {#each starred.artist as artist (artist.id)}
            <button class="list-row" onclick={() => ui.openArtist(artist.id)}>
              <Cover url={coverOf(artist.coverArt ?? artist.id)} alt="" className="row-cover round" />
              <span class="row-main">
                <span class="row-title">{artist.name}</span>
                <span class="row-sub">Starred artist</span>
              </span>
              <Icon name="chevronRight" size={15} />
            </button>
          {/each}
        </div>
      {/if}

      {#if starred.album.length}
        <h2 class="sub-head">Albums</h2>
        <div class="album-grid">
          {#each starred.album as album (album.id)}
            <AlbumCard {album} />
          {/each}
        </div>
      {/if}

      {#if starred.song.length}
        <div class="sec-head">
          <h2 class="sub-head">Songs</h2>
          <button class="text-btn accent" onclick={() => playSongs(starred.song, 0)}>Play all</button>
        </div>
        <div class="track-list">
          {#each starred.song as song, i (song.id)}
            <TrackRow {song} index={i} onplay={() => playSongs(starred.song, i)} />
          {/each}
        </div>
      {/if}

      {#if !starred.artist.length && !starred.album.length && !starred.song.length}
        <p class="muted-line">No stars yet. Tap the … on any song or album to star it.</p>
      {/if}
    {/if}

    {#if segment === 'downloads' && !error}
      {#if downloads.groups.length === 0}
        <p class="muted-line">
          No downloads. Album and playlist pages have a Download button; downloads are the only
          things that play without a connection.
        </p>
      {:else}
        <p class="muted-line">
          {formatBytes(downloads.usedBytes)} used · {formatBytes(downloads.freeBytes)} free on the
          device
        </p>
        <div class="list">
          {#each downloads.groups as group (group.key)}
            <div class="list-row">
              <button
                class="row-main row-main-btn"
                onclick={() => playDownloaded(group.tracks.map((t) => t.item))}
              >
                <Cover url={downloadCover(group.tracks[0])} alt="" className="row-cover" />
                <span class="row-main">
                  <span class="row-title">{group.name}</span>
                  <span class="row-sub">
                    {group.tracks.length} {plural(group.tracks.length, 'song')} ·{' '}
                    {formatBytes(group.bytes)}
                  </span>
                </span>
              </button>
              <button
                class="icon-btn small"
                aria-label={`Play ${group.name}`}
                onclick={() => playDownloaded(group.tracks.map((t) => t.item))}
              >
                <Icon name="play" size={16} />
              </button>
              <button
                class="icon-btn small"
                aria-label={`Delete ${group.name}`}
                onclick={() => deleteGroup(group.tracks.map((t) => t.id), group.name)}
              >
                <Icon name="trash" size={16} />
              </button>
            </div>
          {/each}
        </div>
      {/if}
    {/if}
  </div>
</main>
