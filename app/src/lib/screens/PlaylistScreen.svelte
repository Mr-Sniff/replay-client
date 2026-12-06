<script lang="ts">
  import { settings } from '../stores/settings.svelte';
  import type { Playlist, Song } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { viewUrl } from '../api/art';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { autoDownload } from '../stores/auto-download.svelte';
  import { playlistManager } from '../stores/playlist-manager.svelte';
  import { untrack } from 'svelte';
  import { playlistCoverUrls } from '../api/art';
  import { humanDuration, plural } from '../format';
  import { addToQueue, downloadPlaylist, playNext, playSongs, shuffleSongs, requestWordSyncFor } from '../play';
  import type { PlayContext } from '../native/player';
  import Sheet from '../components/Sheet.svelte';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';
  import TrackRow from '../components/TrackRow.svelte';

  let { id }: { id: string } = $props();

  let playlist = $state<Playlist | null>(null);
  let loading = $state(true);
  let error = $state('');
  let renaming = $state(false);
  let nameDraft = $state('');
  let busy = $state(false);
  let actionsOpen = $state(false);
  const wordSyncReady = $derived(Boolean(settings.s.replayServer && settings.s.replayToken));

  /** Run a playlist action from the sheet, closing the sheet first. */
  function act(action: () => unknown): void {
    actionsOpen = false;
    void action();
  }

  const songs = $derived<Song[]>(playlist?.entry ?? []);
  const following = $derived(playlist ? autoDownload.isFollowing('playlist', playlist.id) : false);
  const coverUrls = $derived(playlistCoverUrls(playlist, songs, 600));
  const totalMs = $derived(songs.reduce((sum, song) => sum + (song.duration ?? 0) * 1000, 0));
  /** What started this queue, recorded on every EVENTS.md v2 play. */
  function playContext(): PlayContext | undefined {
    return playlist ? { type: 'playlist', id: playlist.id, name: playlist.name } : undefined;
  }
  const updated = $derived(
    playlist?.changed || playlist?.created
      ? new Date(playlist.changed ?? playlist.created ?? '').toLocaleDateString('en-GB', {
          day: 'numeric',
          month: 'short',
        })
      : '',
  );

  $effect(() => {
    const playlistId = id;
    if (!playlistId) return;
    void load(playlistId);
  });

  // A song was added to or removed from a playlist in the "Playlists" sheet: refetch quietly.
  let seenChange = playlistManager.changed;
  $effect(() => {
    const changed = playlistManager.changed;
    if (changed === seenChange) return;
    seenChange = changed;
    const playlistId = untrack(() => id);
    void auth
      .require()
      .getPlaylist(playlistId)
      .then((next) => {
        if (id === playlistId) playlist = next;
      })
      .catch(() => {});
  });

  async function load(playlistId: string): Promise<void> {
    loading = true;
    error = '';
    try {
      playlist = await auth.require().getPlaylist(playlistId);
      nameDraft = playlist.name;
    } catch (err) {
      error = friendlyError(err);
    } finally {
      loading = false;
    }
  }

  async function saveName(): Promise<void> {
    const name = nameDraft.trim();
    if (!playlist || !name || name === playlist.name) {
      renaming = false;
      return;
    }
    busy = true;
    try {
      await auth.require().updatePlaylist({ playlistId: playlist.id, name });
      playlist.name = name;
      renaming = false;
      toast.show('Playlist renamed');
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      busy = false;
    }
  }

  async function removePlaylist(): Promise<void> {
    if (!playlist) return;
    if (!confirm(`Delete the playlist "${playlist.name}"? The songs stay in your library.`)) return;
    try {
      await auth.require().deletePlaylist(playlist.id);
      toast.show('Playlist deleted');
      ui.back();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function download(): Promise<void> {
    if (!playlist) return;
    busy = true;
    try {
      await downloadPlaylist(playlist.id, playlist.name, songs);
    } finally {
      busy = false;
    }
  }

  async function toggleAutoDownload(): Promise<void> {
    if (!playlist) return;
    busy = true;
    try {
      if (following) {
        await autoDownload.unfollow('playlist', playlist.id);
        toast.show('Auto-download off');
      } else {
        const added = await autoDownload.follow({
          type: 'playlist',
          id: playlist.id,
          name: playlist.name,
          songCount: songs.length,
        });
        toast.show(
          added ? `Auto-download on · ${added} ${plural(added, 'song')} queued` : 'Auto-download on',
        );
      }
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      busy = false;
    }
  }

  async function queueAll(): Promise<void> {
    if (songs.length) await addToQueue(songs, playContext());
  }
</script>

<main class="screen active">
  <div class="album-head pl-head">
    {#if coverUrls[0]}
      <img class="pl-bg" src={viewUrl(coverUrls[0])} alt="" />
    {/if}
    <div class="album-scrim"></div>
    <button class="iconbtn album-back" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={24} />
    </button>
    {#if playlist}
      <span class="pl-crisp"><Cover urls={coverUrls} alt="" eager /></span>
      <div class="album-head-info">
        <span class="eyebrow">Playlist · {songs.length} {plural(songs.length, 'track')}</span>
        {#if renaming}
          <div class="inline-form rename-row">
            <input
              class="input"
              bind:value={nameDraft}
              onkeydown={(e) => {
                if (e.key === 'Enter') void saveName();
                if (e.key === 'Escape') renaming = false;
              }}
            />
            <button class="btn small" onclick={saveName} disabled={busy}>Save</button>
            <button class="btn small ghost" onclick={() => (renaming = false)}>Cancel</button>
          </div>
        {:else}
          <h1 class="album-title">{playlist.name}</h1>
        {/if}
        {#if playlist.comment}
          <p class="pl-desc">{playlist.comment}</p>
        {/if}
        <p class="album-meta">
          {humanDuration(totalMs)}{updated ? ` · updated ${updated}` : ''}
        </p>
        <div class="album-actions">
          <button class="pill" onclick={() => playSongs(songs, 0, { context: playContext() })} disabled={!songs.length}>
            <Icon name="play" size={16} /> Play
          </button>
          <button class="iconbtn soft" aria-label="Shuffle playlist" onclick={() => shuffleSongs(songs, playContext())} disabled={!songs.length}>
            <Icon name="shuffle" size={20} />
          </button>
          <button class="iconbtn soft" aria-label="Playlist actions" onclick={() => (actionsOpen = true)}>
            <Icon name="more" size={20} />
          </button>
        </div>
      </div>
    {/if}
  </div>

  {#if loading}
    <div class="loading-row"><span class="spinner"></span> Opening the playlist…</div>
  {:else if error}
    <div class="error-box">
      {error}
      <button class="text-btn accent" onclick={() => load(id)}>Try again</button>
    </div>
  {:else if playlist}
    <div class="sec-head"><h2 class="h2">Tracks</h2><span class="mini-note">{humanDuration(totalMs)}</span></div>
    <div class="list">
      {#each songs as song, i (song.id + ':' + i)}
        <TrackRow
          {song}
          index={i}
          showArtist
          stagger={i < 12 ? i : 0}
          onplay={() => playSongs(songs, i, { context: playContext() })}
        />
      {/each}
    </div>
    {#if songs.length === 0}
      <div class="empty">
        <Icon name="queue" size={24} />
        <p>This playlist is empty. Swipe a song left anywhere to add it here.</p>
      </div>
    {/if}
  {/if}
</main>

<Sheet open={actionsOpen} title={playlist?.name ?? 'Playlist'} onclose={() => (actionsOpen = false)}>
  <div class="menu-actions">
    <button onclick={() => act(() => playNext(songs, playContext()))} disabled={!songs.length}>
      <Icon name="queued" /> Play next
    </button>
    <button onclick={() => act(queueAll)} disabled={!songs.length}>
      <Icon name="queue" /> Add to queue
    </button>
    <button onclick={() => act(download)} disabled={busy || !songs.length}>
      <Icon name="download" /> Download
    </button>
    <button class:is-in={following} onclick={() => act(toggleAutoDownload)} disabled={busy}>
      <Icon name="refresh" />
      <span class="grow">Auto-download</span>
      <span class="count">{following ? 'On' : 'Off'}</span>
    </button>
    <button
      onclick={() =>
        act(() => {
          nameDraft = playlist?.name ?? '';
          renaming = true;
        })}
    >
      <Icon name="edit" /> Rename
    </button>
    <button class="danger" onclick={() => act(removePlaylist)}>
      <Icon name="trash" /> Delete playlist
    </button>
    {#if wordSyncReady}
      <button onclick={() => act(() => requestWordSyncFor(songs))} disabled={!songs.length}>
        <Icon name="sparkle" /> Request word sync
      </button>
    {/if}
  </div>
</Sheet>
