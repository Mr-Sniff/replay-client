<script lang="ts">
  import { settings } from '../stores/settings.svelte';
  import type { Album } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import { library } from '../stores/library.svelte';
  import { toast } from '../stores/toast.svelte';
  import { autoDownload } from '../stores/auto-download.svelte';
  import { albumArt } from '../api/art';
  import { humanDuration, plural } from '../format';
  import { addToQueue, downloadAlbum, playNext, playSongs, setAlbumStar, shuffleSongs, requestWordSyncFor } from '../play';
  import Sheet from '../components/Sheet.svelte';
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
  let actionsOpen = $state(false);
  const wordSyncReady = $derived(Boolean(settings.s.replayServer && settings.s.replayToken));

  /** Run an action from the ⋯ sheet, closing the sheet first. */
  function act(action: () => unknown): void {
    actionsOpen = false;
    void action();
  }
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
          <button class="iconbtn soft" aria-label="Album actions" onclick={() => (actionsOpen = true)}>
            <Icon name="more" size={20} />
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

<Sheet open={actionsOpen} title={album?.name ?? 'Album'} onclose={() => (actionsOpen = false)}>
  <div class="menu-actions">
    <button onclick={() => act(() => playNext(album?.song ?? []))} disabled={!album?.song?.length}>
      <Icon name="queued" /> Play next
    </button>
    <button onclick={() => act(queueAll)} disabled={!album?.song?.length}>
      <Icon name="queue" /> Add to queue
    </button>
    <button onclick={() => act(toggleStar)}>
      <Icon name={starred ? 'heartFilled' : 'heart'} /> {starred ? 'Unstar album' : 'Star album'}
    </button>
    <button onclick={() => act(download)} disabled={starting}>
      <Icon name="download" /> Download
    </button>
    <button class:is-in={following} onclick={() => act(toggleAutoDownload)} disabled={starting}>
      <Icon name="refresh" />
      <span class="grow">Auto-download</span>
      <span class="count">{following ? 'On' : 'Off'}</span>
    </button>
    {#if album?.artistId}
      <button onclick={() => act(() => ui.openArtist(album?.artistId ?? ''))}>
        <Icon name="user" /> Go to artist
      </button>
    {/if}
    {#if wordSyncReady}
      <button onclick={() => act(() => requestWordSyncFor(album?.song ?? []))} disabled={!album?.song?.length}>
        <Icon name="sparkle" /> Request word sync
      </button>
    {/if}
  </div>
</Sheet>
