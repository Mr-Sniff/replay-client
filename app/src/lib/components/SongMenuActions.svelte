<script lang="ts">
  import type { Song } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import Icon from './Icon.svelte';
  import { songMenu } from '../stores/song-menu.svelte';
  import { playlistManager } from '../stores/playlist-manager.svelte';
  import { library } from '../stores/library.svelte';
  import { downloads } from '../stores/downloads.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import {
    addToQueue,
    downloadTrack,
    playNext,
    rateSong,
    removeDownloads,
    setSongStar,
    tracksOf,
  } from '../play';
  import { ReplayPlayer } from '../native/player';
  import { player } from '../stores/player.svelte';
  import { settings } from '../stores/settings.svelte';

  let { song, variant = 'sheet' }: { song: Song; variant?: 'sheet' | 'popover' } = $props();

  const popover = $derived(variant === 'popover');
  const replayReady = $derived(Boolean(settings.s.replayServer && settings.s.replayToken));
  const starred = $derived(library.isStarred(song.id, Boolean(song.starred)));
  const downloaded = $derived(Boolean(downloads.byId(song.id)));
  const downloadState = $derived(downloads.statusOf(song.id));
  const downloading = $derived(downloadState === 'queued' || downloadState === 'downloading');

  /**
   * Word sync for this song: 'synced' (lyrics exist), 'pending' (queued/working), 'open' (nothing
   * yet, or failed) or null while checking. The request button only shows for 'open'.
   */
  let wordSync = $state<'synced' | 'pending' | 'open' | null>(null);
  $effect(() => {
    const id = song.id;
    wordSync = null;
    if (!replayReady || !id) return;
    let stale = false;
    void Promise.all([
      ReplayPlayer.getWordLyrics({ songId: id }).catch(() => ({ lyrics: null })),
      ReplayPlayer.getWordSyncRequests().catch(() => ({ requests: [] })),
    ]).then(([words, list]) => {
      if (stale) return;
      const request = list.requests.find((entry) => entry.songId === id);
      if (words.lyrics || request?.done || request?.status === 'done') wordSync = 'synced';
      else if (request && (request.status === 'queued' || request.status === 'processing')) wordSync = 'pending';
      else wordSync = 'open';
    });
    return () => {
      stale = true;
    };
  });

  function close(): void {
    songMenu.close();
  }

  function openPlaylists(): void {
    const current = song;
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

  function playNow(): Promise<void> {
    return run(async () => {
      const queue = await ReplayPlayer.getQueue();
      const at = queue.items.findIndex((t) => t.id === song.id);
      if (at >= 0) await player.skipTo(Math.round(at));
      else
        await ReplayPlayer.setQueue({
          items: tracksOf([song]),
          startIndex: 0,
          reason: 'clickrow',
        });
    });
  }

  function toggleDownload(): Promise<void> {
    return run(() =>
      downloaded ? removeDownloads([song.id]) : downloadTrack(song),
    );
  }

  function requestWordSync(): Promise<void> {
    return run(async () => {
      const result = await ReplayPlayer.requestWordSync({
        songId: song.id,
        title: song.title,
        artist: song.artist ?? '',
        album: song.album,
      });
      toast.show(result.status === 'done' ? 'Already word-synced' : 'Word sync requested');
    });
  }
</script>

{#if !popover}
  <p class="menu-sub">{song.artist ?? ''}{song.album ? ` · ${song.album}` : ''}</p>
{/if}

<div class="menu-actions" class:menu-compact={popover} role={popover ? 'none' : undefined}>
  <button role={popover ? 'menuitem' : undefined} onclick={() => run(() => playNext([song]))}>
    <Icon name="queued" /> Play next
  </button>
  <button role={popover ? 'menuitem' : undefined} onclick={() => run(() => addToQueue([song]))}>
    <Icon name="queue" /> Add to queue
  </button>
  <button role={popover ? 'menuitem' : undefined} onclick={openPlaylists}>
    <Icon name="plus" /> Playlists…
  </button>
  <button
    role={popover ? 'menuitem' : undefined}
    onclick={() =>
      run(() => setSongStar(song, !starred), starred ? 'Removed from starred' : 'Starred')}
  >
    <Icon name={starred ? 'heartFilled' : 'heart'} /> {starred ? 'Unstar' : 'Star'}
  </button>
  <button role={popover ? 'menuitem' : undefined} onclick={playNow}>
    <Icon name="play" /> Play now
  </button>
  <button role={popover ? 'menuitem' : undefined} onclick={toggleDownload}>
    <Icon name={downloaded ? 'trash' : 'download'} />
    {downloaded ? 'Remove download' : downloading ? 'Downloading…' : 'Download'}
  </button>
  {#if replayReady && wordSync === 'open'}
    <button role={popover ? 'menuitem' : undefined} onclick={requestWordSync}>
      <Icon name="sparkle" /> Request word sync
    </button>
  {/if}
</div>

<div class="rating-row" class:rating-compact={popover} role={popover ? 'none' : undefined}>
  <span>Rate</span>
  {#each [1, 2, 3, 4, 5] as value (value)}
    <button
      class="rating-star"
      class:on={(song.userRating ?? 0) >= value}
      role={popover ? 'menuitemradio' : undefined}
      aria-checked={popover ? (song.userRating ?? 0) === value : undefined}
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

<div class="menu-links" role={popover ? 'none' : undefined}>
  {#if song.albumId}
    <button
      role={popover ? 'menuitem' : undefined}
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
      role={popover ? 'menuitem' : undefined}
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
