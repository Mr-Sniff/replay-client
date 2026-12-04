<script lang="ts">
  import type { Playlist, Song } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { viewUrl } from '../api/art';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { applyTintFromCover } from '../images';
  import { playlistCoverUrls } from '../api/art';
  import { humanDuration, plural } from '../format';
  import { addToQueue, downloadPlaylist, playSongs, shuffleSongs } from '../play';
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

  const songs = $derived<Song[]>(playlist?.entry ?? []);
  const coverUrls = $derived(playlistCoverUrls(playlist, songs, 600));
  const totalMs = $derived(songs.reduce((sum, song) => sum + (song.duration ?? 0) * 1000, 0));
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

  $effect(() => {
    if (playlist) applyTintFromCover(coverUrls[0], playlist.id);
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

  async function removeSong(index: number): Promise<void> {
    if (!playlist) return;
    try {
      await auth.require().updatePlaylist({ playlistId: playlist.id, removeIndexes: [index] });
      toast.show('Removed from playlist');
      await load(playlist.id);
    } catch (err) {
      toast.error(friendlyError(err));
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

  async function queueAll(): Promise<void> {
    if (songs.length) await addToQueue(songs);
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
          <button class="pill" onclick={() => playSongs(songs, 0)} disabled={!songs.length}>
            <Icon name="play" size={16} /> Play
          </button>
          <button class="iconbtn soft" aria-label="Shuffle playlist" onclick={() => shuffleSongs(songs)} disabled={!songs.length}>
            <Icon name="shuffle" size={20} />
          </button>
          <button class="iconbtn soft" aria-label="Add playlist to queue" onclick={queueAll} disabled={!songs.length}>
            <Icon name="queue" size={20} />
          </button>
          <button class="iconbtn soft" aria-label="Download playlist" onclick={download} disabled={busy || !songs.length}>
            <Icon name="download" size={20} />
          </button>
        </div>
      </div>
    {/if}
  </div>

  {#if playlist}
    <div class="detail-tools">
      <button class="text-btn" onclick={() => (renaming = !renaming)}>
        {renaming ? 'Cancel rename' : 'Rename'}
      </button>
      <button class="text-btn danger" onclick={removePlaylist}>Delete playlist</button>
    </div>
  {/if}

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
          onplay={() => playSongs(songs, i)}
          onremove={() => removeSong(i)}
        />
      {/each}
    </div>
    {#if songs.length === 0}
      <div class="empty">
        <Icon name="queue" size={24} />
        <p>This playlist is empty. Add songs with the … menu on any track.</p>
      </div>
    {/if}
  {/if}
</main>
