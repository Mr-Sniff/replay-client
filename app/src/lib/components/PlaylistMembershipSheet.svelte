<script lang="ts">
  import type { Playlist, Song } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { toast } from '../stores/toast.svelte';
  import { playlistManager } from '../stores/playlist-manager.svelte';
  import { addSongToPlaylist } from '../play';
  import Sheet from './Sheet.svelte';
  import Icon from './Icon.svelte';

  const song = $derived(playlistManager.song);

  // Keep the last song while the sheet animates out.
  let shown = $state<Song | null>(null);
  let playlists = $state<Playlist[]>([]);
  let marks = $state<Record<string, boolean>>({});
  let busy = $state<Record<string, boolean>>({});
  let loading = $state(false);
  let checking = $state(false);
  let creating = $state(false);
  let error = $state('');
  let newName = $state('');
  let sequence = 0;

  $effect(() => {
    if (song) shown = song;
  });

  $effect(() => {
    const current = song;
    if (current) void load(current);
  });

  function close(): void {
    playlistManager.close();
  }

  /** Run `task` for each item, at most `limit` at a time. */
  async function mapLimit<T>(items: T[], limit: number, task: (item: T) => Promise<void>): Promise<void> {
    let next = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const item = items[next];
        next += 1;
        await task(item);
      }
    });
    await Promise.all(workers);
  }

  async function load(current: Song): Promise<void> {
    const mine = ++sequence;
    loading = true;
    checking = false;
    error = '';
    playlists = [];
    marks = {};
    busy = {};
    newName = '';
    try {
      const list = await auth.require().getPlaylists();
      if (mine !== sequence) return;
      playlists = list;
      loading = false;
      checking = true;
      await mapLimit(list, 4, async (playlist) => {
        try {
          const full = await auth.require().getPlaylist(playlist.id);
          if (mine !== sequence) return;
          const contains = (full.entry ?? []).some((entry) => entry.id === current.id);
          marks = { ...marks, [playlist.id]: contains };
        } catch {
          // A playlist we cannot read simply stays unmarked.
        }
      });
      if (mine !== sequence) return;
    } catch (err) {
      if (mine !== sequence) return;
      error = friendlyError(err);
    } finally {
      if (mine === sequence) {
        loading = false;
        checking = false;
      }
    }
  }

  function countFor(playlist: Playlist, delta: number): Playlist {
    return {
      ...playlist,
      songCount: Math.max(0, (playlist.songCount ?? 0) + delta),
    };
  }

  async function toggle(playlist: Playlist): Promise<void> {
    const current = song;
    if (!current || busy[playlist.id]) return;

    const wasIn = marks[playlist.id] === true;
    const delta = wasIn ? -1 : 1;
    busy = { ...busy, [playlist.id]: true };
    marks = { ...marks, [playlist.id]: !wasIn };
    playlists = playlists.map((entry) => (entry.id === playlist.id ? countFor(entry, delta) : entry));

    try {
      if (wasIn) {
        const full = await auth.require().getPlaylist(playlist.id);
        const indexes: number[] = [];
        (full.entry ?? []).forEach((entry, index) => {
          if (entry.id === current.id) indexes.push(index);
        });
        if (indexes.length) {
          await auth.require().updatePlaylist({ playlistId: playlist.id, removeIndexes: indexes });
        }
      } else {
        await addSongToPlaylist(playlist.id, current.id);
      }
      toast.show(wasIn ? `Removed from ${playlist.name}` : `Added to ${playlist.name}`);
      playlistManager.bump();
    } catch (err) {
      marks = { ...marks, [playlist.id]: wasIn };
      playlists = playlists.map((entry) =>
        entry.id === playlist.id ? countFor(entry, -delta) : entry,
      );
      toast.error(friendlyError(err));
    } finally {
      busy = { ...busy, [playlist.id]: false };
    }
  }

  async function createWith(): Promise<void> {
    const current = song;
    const name = newName.trim();
    if (!current || !name || creating) return;

    const known = new Set(playlists.map((playlist) => playlist.id));
    creating = true;
    try {
      await auth.require().createPlaylist(name, [current.id]);
      toast.show(`Created ${name}`);
      playlistManager.bump();
      newName = '';
      const list = await auth.require().getPlaylists();
      playlists = list;
      const created = list.find((playlist) => !known.has(playlist.id)) ?? list.find((playlist) => playlist.name === name);
      if (created) marks = { ...marks, [created.id]: true };
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      creating = false;
    }
  }
</script>

<Sheet open={Boolean(song)} title="Manage playlists" onclose={close}>
  {#if shown}
    <p class="menu-sub">{shown.title}{shown.artist ? ` · ${shown.artist}` : ''}</p>

    {#if loading}
      <p class="muted-line">Loading playlists…</p>
    {:else if error}
      <div class="error-box">{error}</div>
    {:else}
      <div class="menu-actions">
        {#each playlists as playlist (playlist.id)}
          {@const marked = marks[playlist.id] === true}
          <button
            class="pl-row"
            class:is-in={marked}
            aria-pressed={marked}
            disabled={busy[playlist.id] || (checking && marks[playlist.id] === undefined)}
            onclick={() => toggle(playlist)}
          >
            {#if busy[playlist.id] || (checking && marks[playlist.id] === undefined)}
              <span class="spinner"></span>
            {:else}
              <Icon name={marked ? 'check' : 'plus'} />
            {/if}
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
        <button class="btn small" disabled={!newName.trim() || creating} onclick={createWith}>
          Create
        </button>
      </div>
    {/if}
  {/if}
</Sheet>
