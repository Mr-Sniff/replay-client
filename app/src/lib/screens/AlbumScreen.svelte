<script lang="ts">
  import type { Album } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import { library } from '../stores/library.svelte';
  import { toast } from '../stores/toast.svelte';
  import { applyCoverUrl } from '../fluid';
  import { clock, humanDuration, plural } from '../format';
  import { downloadAlbum, playSongs, setAlbumStar, shuffleSongs } from '../play';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';
  import TrackRow from '../components/TrackRow.svelte';

  let { id }: { id: string } = $props();

  let album = $state<Album | null>(null);
  let loading = $state(true);
  let error = $state('');
  let starting = $state(false);

  const songs = $derived(album?.song ?? []);
  const coverUrl = $derived(
    album?.coverArt && auth.client ? auth.client.getCoverArt(album.coverArt, 800) : '',
  );
  const starred = $derived(album ? library.isStarred(album.id, Boolean(album.starred)) : false);
  const totalMs = $derived(
    songs.reduce((sum, song) => sum + (song.duration ?? 0) * 1000, 0),
  );

  $effect(() => {
    const albumId = id;
    if (!albumId) return;
    void load(albumId);
  });

  $effect(() => {
    if (album) applyCoverUrl(coverUrl || undefined, 'albums');
  });

  async function load(albumId: string): Promise<void> {
    loading = true;
    error = '';
    try {
      album = await auth.require().getAlbum(albumId);
    } catch (err) {
      error = friendlyError(err);
    } finally {
      loading = false;
    }
  }

  async function playAll(): Promise<void> {
    if (!songs.length) return;
    await playSongs(songs, 0);
  }

  async function shufflePlay(): Promise<void> {
    if (!songs.length) return;
    await shuffleSongs(songs);
  }

  async function download(): Promise<void> {
    if (!album) return;
    starting = true;
    try {
      await downloadAlbum(album);
    } finally {
      starting = false;
    }
  }

  async function toggleStar(): Promise<void> {
    if (!album) return;
    try {
      await setAlbumStar(album, !starred);
      toast.show(starred ? 'Removed from starred' : 'Album starred');
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }
</script>

<main class="screen">
  <div class="detail-nav">
    <button class="icon-btn small" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={17} />
    </button>
    <span>Album</span>
    <button
      class="icon-btn small end"
      aria-label={starred ? 'Unstar album' : 'Star album'}
      class:on={starred}
      onclick={toggleStar}
    >
      <Icon name={starred ? 'heartFilled' : 'heart'} size={16} />
    </button>
  </div>

  {#if loading}
    <div class="loading-row"><span class="spinner"></span> Opening the album…</div>
  {:else if error}
    <div class="error-box">
      {error}
      <button class="text-btn accent" onclick={() => load(id)}>Try again</button>
    </div>
  {:else if album}
    <header class="detail-hero">
      <Cover url={coverUrl} alt="" className="detail-cover" eager />
      <p class="kicker">
        {album.year ? `${album.year} · ` : ''}{songs.length} {plural(songs.length, 'song')} ·{' '}
        {humanDuration(totalMs)}
      </p>
      <h1 class="detail-title glow">{album.name}</h1>
      {#if album.artist}
        <button class="detail-sub" onclick={() => ui.openArtist(album?.artistId ?? '')}>
          {album.artist}
          {#if album.artistId}<Icon name="chevronRight" size={12} />{/if}
        </button>
      {/if}

      <div class="hero-actions">
        <button class="btn" onclick={playAll}><Icon name="play" size={14} /> Play</button>
        <button class="btn ghost" onclick={shufflePlay}>
          <Icon name="shuffle" size={14} /> Shuffle
        </button>
        <button class="btn ghost" onclick={download} disabled={starting}>
          <Icon name="download" size={14} /> {starting ? 'Starting…' : 'Download'}
        </button>
      </div>
    </header>

    <div class="page-body">
      <div class="track-list">
        {#each songs as song, i (song.id)}
          <TrackRow {song} index={i} onplay={() => playSongs(songs, i)} />
        {/each}
      </div>
      {#if songs.length === 0}
        <p class="muted-line">This album has no tracks the server can see.</p>
      {/if}
      <p class="muted-line end-note">Total length {clock(totalMs)}.</p>
    </div>
  {/if}
</main>
