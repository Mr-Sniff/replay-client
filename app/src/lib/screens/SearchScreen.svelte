<script lang="ts">
  import type { SearchResult } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import { playSongs } from '../play';
  import { plural } from '../format';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';
  import TrackRow from '../components/TrackRow.svelte';
  import AlbumCard from '../components/AlbumCard.svelte';

  let query = $state('');
  let result = $state<SearchResult>({});
  let searching = $state(false);
  let searched = $state(false);
  let error = $state('');
  let sequence = 0;

  const artists = $derived(result.artist ?? []);
  const albums = $derived(result.album ?? []);
  const songs = $derived(result.song ?? []);
  const empty = $derived(searched && !searching && !error && !artists.length && !albums.length && !songs.length);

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
    const timer = setTimeout(() => {
      void run(q, mine);
    }, 350);
    return () => clearTimeout(timer);
  });

  async function run(q: string, mine: number): Promise<void> {
    try {
      const found = await auth.require().search3(q, { artistCount: 12, albumCount: 24, songCount: 40 });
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

  function coverOf(id: string | undefined): string {
    return id && auth.client ? auth.client.getCoverArt(id, 200) : '';
  }
</script>

<main class="screen">
  <header class="hero compact search-hero">
    <p class="kicker">Search</p>
    <h1 class="hero-title">Find it.</h1>
    <label class="search-box">
      <Icon name="search" size={18} />
      <input
        type="search"
        placeholder="Artists, albums, songs"
        autocomplete="off"
        autocapitalize="none"
        bind:value={query}
        aria-label="Search your library"
      />
      {#if query}
        <button
          class="search-clear"
          aria-label="Clear search"
          onclick={() => (query = '')}
        >
          <Icon name="close" size={15} />
        </button>
      {/if}
    </label>
  </header>

  <div class="page-body">
    {#if searching}
      <div class="loading-row"><span class="spinner"></span> Searching…</div>
    {/if}

    {#if error}
      <div class="error-box">{error}</div>
    {/if}

    {#if !query.trim()}
      <p class="muted-line">
        Type a name. Results appear as you pause — artists, albums and individual songs.
      </p>
    {:else if empty}
      <p class="muted-line">Nothing matches “{query.trim()}”.</p>
    {/if}

    {#if artists.length}
      <section class="section">
        <div class="sec-head">
          <h2>Artists</h2>
          <span class="sec-meta">{artists.length}</span>
        </div>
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
        </div>
      </section>
    {/if}

    {#if albums.length}
      <section class="section">
        <div class="sec-head">
          <h2>Albums</h2>
          <span class="sec-meta">{albums.length}</span>
        </div>
        <div class="album-grid">
          {#each albums as album (album.id)}
            <AlbumCard {album} />
          {/each}
        </div>
      </section>
    {/if}

    {#if songs.length}
      <section class="section">
        <div class="sec-head">
          <h2>Songs</h2>
          <button class="text-btn accent" onclick={() => playSongs(songs, 0)}>Play all</button>
        </div>
        <div class="track-list">
          {#each songs as song, i (song.id)}
            <TrackRow {song} index={i} onplay={() => playSongs(songs, i)} />
          {/each}
        </div>
      </section>
    {/if}
  </div>
</main>
