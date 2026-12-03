<script lang="ts">
  import type { Playlist } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import type { Song } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { applyCoverUrl } from '../fluid';
  import { humanDuration, plural } from '../format';
  import { downloadPlaylist, playSongs, shuffleSongs } from '../play';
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
  const coverUrl = $derived(
    playlist?.coverArt && auth.client
      ? auth.client.getCoverArt(playlist.coverArt, 600)
      : playlist && auth.client
        ? auth.client.getCoverArt(playlist.id, 600)
        : '',
  );
  const totalMs = $derived(songs.reduce((sum, song) => sum + (song.duration ?? 0) * 1000, 0));

  $effect(() => {
    const playlistId = id;
    if (!playlistId) return;
    void load(playlistId);
  });

  $effect(() => {
    if (playlist) applyCoverUrl(coverUrl || undefined, 'tracks');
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
</script>

<main class="screen">
  <div class="detail-nav">
    <button class="icon-btn small" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={17} />
    </button>
    <span>Playlist</span>
  </div>

  {#if loading}
    <div class="loading-row"><span class="spinner"></span> Opening the playlist…</div>
  {:else if error}
    <div class="error-box">
      {error}
      <button class="text-btn accent" onclick={() => load(id)}>Try again</button>
    </div>
  {:else if playlist}
    <header class="detail-hero">
      <Cover url={coverUrl} alt="" className="detail-cover" eager />
      <p class="kicker">
        Playlist · {songs.length} {plural(songs.length, 'song')} · {humanDuration(totalMs)}
      </p>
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
        <h1 class="detail-title glow">{playlist.name}</h1>
      {/if}

      <div class="hero-actions">
        <button class="btn" onclick={() => playSongs(songs, 0)}>
          <Icon name="play" size={14} /> Play
        </button>
        <button class="btn ghost" onclick={() => shuffleSongs(songs)}>
          <Icon name="shuffle" size={14} /> Shuffle
        </button>
        <button class="btn ghost" onclick={download} disabled={busy || !songs.length}>
          <Icon name="download" size={14} /> Download
        </button>
      </div>

      <div class="text-actions">
        <button class="text-btn" onclick={() => (renaming = !renaming)}>
          {renaming ? 'Cancel rename' : 'Rename'}
        </button>
        <button class="text-btn danger" onclick={removePlaylist}>Delete playlist</button>
      </div>
    </header>

    <div class="page-body">
      <div class="track-list">
        {#each songs as song, i (song.id + ':' + i)}
          <TrackRow
            {song}
            index={i}
            onplay={() => playSongs(songs, i)}
            onremove={() => removeSong(i)}
          />
        {/each}
      </div>
      {#if songs.length === 0}
        <p class="muted-line">
          This playlist is empty. Add songs with the … menu on any track.
        </p>
      {/if}
    </div>
  {/if}
</main>
