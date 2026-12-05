<script lang="ts">
  import type { Album } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import { library } from '../stores/library.svelte';
  import { toast } from '../stores/toast.svelte';
  import { autoDownload } from '../stores/auto-download.svelte';
  import { albumArt } from '../api/art';
  import { humanDuration, plural } from '../format';
  import { addToQueue, downloadAlbum, playSongs, setAlbumStar, shuffleSongs } from '../play';
  import HalftoneHeader from '../components/HalftoneHeader.svelte';
  import Icon from '../components/Icon.svelte';
  import TrackRow from '../components/TrackRow.svelte';

  let { id }: { id: string } = $props();

  let album = $state<Album | null>(null);
  let loading = $state(true);
  let error = $state('');
  let starting = $state(false);

  const songs = $derived(album?.song ?? []);
  const coverUrl = $derived(albumArt(album, 800));
  const starred = $derived(album ? library.isStarred(album.id, Boolean(album.starred)) : false);
  const following = $derived(album ? autoDownload.isFollowing('album', album.id) : false);
  const totalMs = $derived(songs.reduce((sum, song) => sum + (song.duration ?? 0) * 1000, 0));

  $effect(() => {
    const albumId = id;
    if (!albumId) return;
    void load(albumId);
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

  async function queueAll(): Promise<void> {
    if (!songs.length) return;
    await addToQueue(songs);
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

  async function toggleAutoDownload(): Promise<void> {
    if (!album) return;
    starting = true;
    try {
      if (following) {
        await autoDownload.unfollow('album', album.id);
        toast.show('Auto-download off');
      } else {
        const added = await autoDownload.follow({
          type: 'album',
          id: album.id,
          name: album.name,
          songCount: songs.length,
        });
        toast.show(
          added ? `Auto-download on · ${added} ${plural(added, 'song')} queued` : 'Auto-download on',
        );
      }
    } catch (err) {
      toast.error(friendlyError(err));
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

<main class="screen active">
  <div class="album-head">
    <HalftoneHeader url={coverUrl} seed={album?.id ?? id} spacing={7} />
    <div class="album-scrim"></div>
    <button class="iconbtn album-back" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={24} />
    </button>
    {#if album}
      <div class="album-head-info">
        <span class="eyebrow">Album{ album.year ? ` · ${album.year}` : '' }</span>
        <h1 class="album-title">{album.name}</h1>
        {#if album.artist}
          <button
            class="album-artist as-button"
            onclick={() => album?.artistId && ui.openArtist(album.artistId)}
          >
            {album.artist}
          </button>
        {/if}
        <p class="album-meta">
          {songs.length} {plural(songs.length, 'track')} · {humanDuration(totalMs)}
          {#if album.genre} · {album.genre}{/if}
        </p>
        <div class="album-actions">
          <button class="pill" onclick={playAll} aria-label={`Play ${album.name}`}>
            <Icon name="play" size={16} /> Play
          </button>
          <button class="iconbtn soft" aria-label="Shuffle album" onclick={shufflePlay}>
            <Icon name="shuffle" size={20} />
          </button>
          <button class="iconbtn soft" aria-label="Add album to queue" onclick={queueAll}>
            <Icon name="queue" size={20} />
          </button>
          <button class="iconbtn soft" aria-label={starred ? 'Unstar album' : 'Star album'} class:on={starred} onclick={toggleStar}>
            <Icon name={starred ? 'heartFilled' : 'heart'} size={20} />
          </button>
          <button
            class="iconbtn soft"
            class:on={following}
            aria-label="Auto-download album"
            title={following ? 'Auto-download on' : 'Auto-download new songs'}
            onclick={toggleAutoDownload}
            disabled={starting}
          >
            <Icon name="refresh" size={20} />
          </button>
          <button class="iconbtn soft" aria-label="Download album" onclick={download} disabled={starting}>
            <Icon name="download" size={20} />
          </button>
        </div>
      </div>
    {/if}
  </div>

  {#if loading}
    <div class="loading-row"><span class="spinner"></span> Opening the album…</div>
  {:else if error}
    <div class="error-box">
      {error}
      <button class="text-btn accent" onclick={() => load(id)}>Try again</button>
    </div>
  {:else if album}
    <div class="sec-head"><h2 class="h2">Tracks</h2><span class="mini-note">{humanDuration(totalMs)}</span></div>
    <div class="list">
      {#each songs as song, i (song.id)}
        <TrackRow {song} index={i} stagger={i < 12 ? i : 0} onplay={() => playSongs(songs, i)} />
      {/each}
    </div>
    {#if songs.length === 0}
      <div class="empty"><Icon name="disc" size={24} /><p>This album has no tracks the server can see.</p></div>
    {/if}
  {/if}
</main>
