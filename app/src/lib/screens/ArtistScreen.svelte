<script lang="ts">
  import type { Album, Artist } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { player } from '../stores/player.svelte';
  import { plays } from '../stores/plays.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { autoDownload } from '../stores/auto-download.svelte';
  import { albumArt, artistArt } from '../api/art';
  import { humanDuration, plural } from '../format';
  import { playSongs } from '../play';
  import HalftoneHeader from '../components/HalftoneHeader.svelte';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';
  import AlbumCard from '../components/AlbumCard.svelte';

  let { id }: { id: string } = $props();

  let artist = $state<Artist | null>(null);
  let loading = $state(true);
  let error = $state('');
  let starting = $state(false);

  const albums = $derived<Album[]>(artist?.album ?? []);
  const coverUrl = $derived(artistArt(artist, 800) || albumArt(albums[0], 800));
  const roundArt = $derived(albumArt(albums[0], 400) || artistArt(artist, 400));
  const trackCount = $derived(albums.reduce((sum, album) => sum + (album.songCount ?? 0), 0));
  const albumCount = $derived(artist?.albumCount ?? albums.length);
  const following = $derived(artist ? autoDownload.isFollowing('artist', artist.id) : false);
  const stats = $derived.by(() => {
    const all = plays.merged(player.currentPlay);
    let ms = 0;
    let count = 0;
    for (const play of all) {
      if (play.track.artist !== artist?.name) continue;
      ms += play.msPlayed;
      count++;
    }
    return { ms, plays: count };
  });

  $effect(() => {
    const artistId = id;
    if (!artistId) return;
    void load(artistId);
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

  async function playAll(): Promise<void> {
    if (!albums.length || starting) return;
    starting = true;
    try {
      const client = auth.require();
      const full = await Promise.all(
        albums.map(async (album) => (album.song?.length ? album : await client.getAlbum(album.id))),
      );
      const songs = full.flatMap((album) => album.song ?? []);
      if (!songs.length) {
        toast.error('No tracks for this artist.');
        return;
      }
      await playSongs(songs, 0);
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      starting = false;
    }
  }

  async function toggleAutoDownload(): Promise<void> {
    if (!artist) return;
    starting = true;
    try {
      if (following) {
        await autoDownload.unfollow('artist', artist.id);
        toast.show('Auto-download off');
      } else {
        const added = await autoDownload.follow({
          type: 'artist',
          id: artist.id,
          name: artist.name,
          songCount: trackCount,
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
</script>

<main class="screen active">
  <div class="album-head artist-head">
    <HalftoneHeader url={coverUrl} seed={artist?.id ?? id} spacing={7} />
    <div class="album-scrim"></div>
    <button class="iconbtn album-back" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={24} />
    </button>
    {#if artist}
      <span class="artist-crisp"><Cover url={roundArt} alt="" eager /></span>
      <div class="album-head-info">
        <span class="eyebrow">Artist</span>
        <h1 class="album-title">{artist.name}</h1>
        <p class="album-meta">
          {albumCount} {plural(albumCount, 'album')} · {trackCount} {plural(trackCount, 'track')}
          {#if stats.plays} · {stats.plays} {plural(stats.plays, 'play')}{/if}
        </p>
        <div class="album-actions">
          <button class="pill" onclick={playAll} disabled={starting || !albums.length}>
            <Icon name="play" size={16} /> {starting ? 'Collecting…' : 'Play'}
          </button>
          <button
            class="iconbtn soft"
            class:on={following}
            aria-label="Auto-download artist"
            title={following ? 'Auto-download on' : 'Auto-download new songs'}
            onclick={toggleAutoDownload}
            disabled={starting}
          >
            <Icon name="refresh" size={20} />
          </button>
          <span class="mini-note">{stats.ms ? humanDuration(stats.ms) : 'No plays yet'}</span>
        </div>
      </div>
    {/if}
  </div>

  {#if loading}
    <div class="loading-row"><span class="spinner"></span> Finding the artist…</div>
  {:else if error}
    <div class="error-box">
      {error}
      <button class="text-btn accent" onclick={() => load(id)}>Try again</button>
    </div>
  {:else if artist}
    <div class="sec-head"><h2 class="h2">Albums</h2><span class="mini-note">{albums.length} {plural(albums.length, 'release')}</span></div>
    {#if albums.length}
      <div class="grid">
        {#each albums as album, i (album.id)}
          <AlbumCard {album} stagger={i < 12 ? i : 0} />
        {/each}
      </div>
    {:else}
      <div class="empty"><Icon name="disc" size={24} /><p>The server lists no albums for this artist.</p></div>
    {/if}
  {/if}
</main>
