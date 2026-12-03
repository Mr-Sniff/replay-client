<script lang="ts">
  import type { Album, Artist } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import { applyCoverUrl } from '../fluid';
  import { plural } from '../format';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';
  import AlbumCard from '../components/AlbumCard.svelte';

  let { id }: { id: string } = $props();

  let artist = $state<Artist | null>(null);
  let loading = $state(true);
  let error = $state('');

  const albums = $derived<Album[]>(artist?.album ?? []);

  const coverUrl = $derived(
    artist
      ? (artist.coverArt && auth.client
          ? auth.client.getCoverArt(artist.coverArt, 600)
          : albums[0]?.coverArt && auth.client
            ? auth.client.getCoverArt(albums[0].coverArt, 600)
            : '')
      : '',
  );

  const albumCount = $derived(artist?.albumCount ?? albums.length);

  $effect(() => {
    const artistId = id;
    if (!artistId) return;
    void load(artistId);
  });

  $effect(() => {
    if (artist) applyCoverUrl(coverUrl || undefined, 'artists');
  });

  async function load(artistId: string): Promise<void> {
    loading = true;
    error = '';
    try {
      artist = await auth.require().getArtist(artistId);
    } catch (err) {
      error = friendlyError(err);
    } finally {
      loading = false;
    }
  }
</script>

<main class="screen">
  <div class="detail-nav">
    <button class="icon-btn small" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={17} />
    </button>
    <span>Artist</span>
  </div>

  {#if loading}
    <div class="loading-row"><span class="spinner"></span> Finding the artist…</div>
  {:else if error}
    <div class="error-box">
      {error}
      <button class="text-btn accent" onclick={() => load(id)}>Try again</button>
    </div>
  {:else if artist}
    <header class="detail-hero">
      <Cover url={coverUrl} alt="" className="detail-cover round" eager />
      <p class="kicker">{albumCount} {plural(albumCount, 'album')} · Artist</p>
      <h1 class="detail-title">{artist.name}</h1>
    </header>

    <div class="page-body">
      <div class="sec-head"><h2>Albums</h2></div>
      {#if albums.length}
        <div class="album-grid">
          {#each albums as album (album.id)}
            <AlbumCard {album} />
          {/each}
        </div>
      {:else}
        <p class="muted-line">The server lists no albums for this artist.</p>
      {/if}
    </div>
  {/if}
</main>
