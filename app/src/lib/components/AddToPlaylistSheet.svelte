<script lang="ts">
  import type { Playlist } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { toast } from '../stores/toast.svelte';
  import { addSongToPlaylist } from '../play';
  import Sheet from './Sheet.svelte';
  import Icon from './Icon.svelte';

  let {
    open,
    songId,
    onclose,
    onadded,
  }: {
    open: boolean;
    songId: string;
    onclose: () => void;
    /** Called after the song really joined a playlist, so the caller can dismiss its sheet too. */
    onadded?: () => void;
  } = $props();

  let playlists = $state<Playlist[]>([]);
  let loading = $state(false);
  let error = $state('');
  let newName = $state('');
  let busy = $state(false);

  $effect(() => {
    if (!open) return;
    void load();
  });

  async function load(): Promise<void> {
    loading = true;
    error = '';
    try {
      playlists = await auth.require().getPlaylists();
    } catch (err) {
      error = friendlyError(err);
    } finally {
      loading = false;
    }
  }

  async function addTo(playlist: Playlist): Promise<void> {
    if (busy) return;
    busy = true;
    try {
      await addSongToPlaylist(playlist.id, songId);
      toast.show(`Added to ${playlist.name}`);
      newName = '';
      onadded?.();
      onclose();
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      busy = false;
    }
  }

  async function createWith(): Promise<void> {
    const name = newName.trim();
    if (!name || busy) return;
    busy = true;
    try {
      await auth.require().createPlaylist(name, [songId]);
      toast.show(`Created ${name}`);
      newName = '';
      onadded?.();
      onclose();
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      busy = false;
    }
  }
</script>

<Sheet {open} title="Add to playlist" {onclose}>
  {#if loading}
    <p class="muted-line">Loading playlists…</p>
  {:else if error}
    <div class="error-box">{error}</div>
  {:else}
    <div class="menu-actions">
      {#each playlists as playlist (playlist.id)}
        <button disabled={busy} onclick={() => addTo(playlist)}>
          <Icon name="queue" />
          <span class="grow">{playlist.name}</span>
          <span class="count">{playlist.songCount ?? 0}</span>
        </button>
      {/each}
      {#if playlists.length === 0}
        <p class="muted-line">No playlists yet. Name one below.</p>
      {/if}
    </div>
    <div class="inline-form">
      <input
        class="input"
        placeholder="New playlist name"
        bind:value={newName}
        onkeydown={(e) => {
          if (e.key === 'Enter') void createWith();
        }}
      />
      <button class="btn small" disabled={!newName.trim() || busy} onclick={createWith}>Create</button>
    </div>
  {/if}
</Sheet>
