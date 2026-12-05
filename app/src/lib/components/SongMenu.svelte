<script lang="ts">
  import Sheet from './Sheet.svelte';
  import Icon from './Icon.svelte';
  import { songMenu } from '../stores/song-menu.svelte';
  import { playlistManager } from '../stores/playlist-manager.svelte';
  import { library } from '../stores/library.svelte';
  import { downloads } from '../stores/downloads.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import { addToQueue, downloadTrack, playNext, rateSong, removeDownloads, setSongStar, tracksOf } from '../play';
  import { ReplayPlayer } from '../native/player';
  import { player } from '../stores/player.svelte';

  const song = $derived(songMenu.song);
  const starred = $derived(song ? library.isStarred(song.id, Boolean(song.starred)) : false);
  const downloaded = $derived(song ? Boolean(downloads.byId(song.id)) : false);
  const downloadState = $derived(song ? downloads.statusOf(song.id) : undefined);
  const downloading = $derived(downloadState === 'queued' || downloadState === 'downloading');

  function close(): void {
    songMenu.close();
  }

  function openPlaylists(): void {
    const current = song;
    if (!current) return;
    songMenu.close();
    playlistManager.open(current);
  }

  async function run(action: () => Promise<void>, message?: string): Promise<void> {
    try {
      await action();
      if (message) toast.show(message);
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      close();
    }
  }
</script>

<Sheet open={Boolean(song)} title={song?.title ?? ''} onclose={close}>
  {#if song}
    <p class="menu-sub">{song.artist ?? ''}{song.album ? ` · ${song.album}` : ''}</p>

    <div class="menu-actions">
      <button onclick={() => run(() => playNext([song]))}>
        <Icon name="queued" /> Play next
      </button>
      <button onclick={() => run(() => addToQueue([song]))}>
        <Icon name="queue" /> Add to queue
      </button>
      <button onclick={openPlaylists}>
        <Icon name="plus" /> Playlists
      </button>
      <button
        onclick={() =>
          run(() => setSongStar(song, !starred), starred ? 'Removed from starred' : 'Starred')}
      >
        <Icon name={starred ? 'heartFilled' : 'heart'} /> {starred ? 'Unstar' : 'Star'}
      </button>
      <button
        onclick={() =>
          run(async () => {
            const queue = await ReplayPlayer.getQueue();
            const at = queue.items.findIndex((t) => t.id === song.id);
            if (at >= 0) await player.skipTo(Math.round(at));
            else
              await ReplayPlayer.setQueue({ items: tracksOf([song]), startIndex: 0, reason: 'clickrow' });
          })}
      >
        <Icon name="play" /> Play now
      </button>
      <button
        onclick={() =>
          run(() =>
            downloaded
              ? removeDownloads([song.id])
              : downloadTrack(song),
          )}
      >
        <Icon name={downloaded ? 'trash' : 'download'} />
        {downloaded ? 'Remove download' : downloading ? 'Downloading…' : 'Download'}
      </button>
    </div>

    <div class="rating-row">
      <span>Rate</span>
      {#each [1, 2, 3, 4, 5] as value (value)}
        <button
          class="rating-star"
          class:on={(song.userRating ?? 0) >= value}
          aria-label={`${value} star${value === 1 ? '' : 's'}`}
          onclick={() =>
            run(
              () => rateSong(song, song.userRating === value ? 0 : value),
              value === song.userRating ? 'Rating cleared' : `Rated ${value}`,
            )}
        >
          ★
        </button>
      {/each}
    </div>

    <div class="menu-links">
      {#if song.albumId}
        <button
          onclick={() => {
            const albumId = song.albumId;
            close();
            ui.openAlbum(albumId ?? '');
          }}
        >
          Go to album <Icon name="chevronRight" size={14} />
        </button>
      {/if}
      {#if song.artistId}
        <button
          onclick={() => {
            const artistId = song.artistId;
            close();
            ui.openArtist(artistId ?? '');
          }}
        >
          Go to artist <Icon name="chevronRight" size={14} />
        </button>
      {/if}
    </div>
  {/if}
</Sheet>
