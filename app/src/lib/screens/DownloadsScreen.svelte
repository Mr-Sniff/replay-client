<script lang="ts">
  import { onMount } from 'svelte';
  import type { Playlist } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import type { DownloadedTrack } from '../native/player';
  import { auth } from '../stores/auth.svelte';
  import { downloads, downloadCover } from '../stores/downloads.svelte';
  import type { DownloadGroupView } from '../stores/downloads.svelte';
  import { autoDownload } from '../stores/auto-download.svelte';
  import { settings } from '../stores/settings.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { cancelDownloads, playSongs, removeDownloads, retryDownloads, songFromTrack } from '../play';
  import { formatBytes, formatNumber, plural, titleCase } from '../format';
  import Segmented from '../components/Segmented.svelte';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';
  import Sheet from '../components/Sheet.svelte';

  type DownloadSegment = 'songs' | 'albums' | 'artists';
  type DownloadSort = 'recent' | 'name' | 'size';

  const SORT_KEY = 'rp.downloadsSort.v1';
  /** Compact queue/failed lists show this many rows before "and N more". */
  const QUEUE_LIMIT = 100;
  const SEGMENTS: { value: DownloadSegment; label: string }[] = [
    { value: 'songs', label: 'Songs' },
    { value: 'albums', label: 'Albums' },
    { value: 'artists', label: 'Artists' },
  ];

  function loadSort(): DownloadSort {
    try {
      const saved = localStorage.getItem(SORT_KEY);
      return saved === 'name' || saved === 'size' ? saved : 'recent';
    } catch {
      return 'recent';
    }
  }

  interface ArtistView {
    key: string;
    name: string;
    tracks: DownloadedTrack[];
    bytes: number;
    addedAt: number;
  }

  let segment = $state<DownloadSegment>('songs');
  let query = $state('');
  let sort = $state<DownloadSort>(loadSort());
  let adding = $state(false);
  let playlists = $state<Playlist[]>([]);
  let loadingPlaylists = $state(false);
  let busy = $state(false);
  let showQueue = $state(false);
  let showFailed = $state(false);

  const q = $derived(query.trim().toLowerCase());
  const downloading = $derived(
    downloads.active.filter((track) => track.status === 'downloading'),
  );
  const queued = $derived(downloads.active.filter((track) => track.status === 'queued'));
  const failed = $derived(downloads.failed);
  const batchPercent = $derived(
    downloads.batchTotal > 0
      ? Math.min(100, Math.round((downloads.batchDone / downloads.batchTotal) * 100))
      : 0,
  );

  onMount(() => {
    void downloads.refresh();
    void autoDownload.init();
  });

  function setSort(value: string): void {
    sort = value as DownloadSort;
    try {
      localStorage.setItem(SORT_KEY, sort);
    } catch {
      // storage unavailable: the choice lasts for this session only
    }
  }

  function matchesTrack(track: DownloadedTrack, needle: string): boolean {
    if (!needle) return true;
    const item = track.item;
    const haystack = [item.title, item.artist, item.album, ...track.groups.map((g) => g.name)]
      .join(' ')
      .toLowerCase();
    return haystack.includes(needle);
  }

  function timeOf(track: DownloadedTrack): number {
    const at = Date.parse(track.addedAt);
    return Number.isNaN(at) ? 0 : at;
  }

  function sortTracks(list: DownloadedTrack[]): DownloadedTrack[] {
    const out = [...list];
    if (sort === 'name') out.sort((a, b) => a.item.title.localeCompare(b.item.title));
    else if (sort === 'size') out.sort((a, b) => (b.bytes || 0) - (a.bytes || 0));
    else out.sort((a, b) => timeOf(b) - timeOf(a));
    return out;
  }

  const songs = $derived.by(() => sortTracks(downloads.done.filter((t) => matchesTrack(t, q))));

  const albums = $derived.by(() => {
    const list = downloads.groups
      .filter((g) => g.type === 'album')
      .filter(
        (g) =>
          !q ||
          g.name.toLowerCase().includes(q) ||
          g.tracks.some((track) => matchesTrack(track, q)),
      );
    const out = [...list];
    if (sort === 'name') out.sort((a, b) => a.name.localeCompare(b.name));
    else if (sort === 'size') out.sort((a, b) => b.bytes - a.bytes);
    else out.sort((a, b) => groupTime(b) - groupTime(a));
    return out;
  });

  const artists = $derived.by(() => {
    const map = new Map<string, ArtistView>();
    for (const track of downloads.done) {
      const key = track.item.artistId ?? track.item.artist ?? 'unknown';
      let view = map.get(key);
      if (!view) {
        view = {
          key,
          name: track.item.artist || 'Unknown artist',
          tracks: [],
          bytes: 0,
          addedAt: 0,
        };
        map.set(key, view);
      }
      view.tracks.push(track);
      view.bytes += track.bytes || 0;
      view.addedAt = Math.max(view.addedAt, timeOf(track));
    }
    let list = [...map.values()].filter(
      (g) =>
        !q || g.name.toLowerCase().includes(q) || g.tracks.some((track) => matchesTrack(track, q)),
    );
    if (sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name));
    else if (sort === 'size') list.sort((a, b) => b.bytes - a.bytes);
    else list.sort((a, b) => b.addedAt - a.addedAt);
    return list;
  });

  function groupTime(group: DownloadGroupView): number {
    return group.tracks.reduce((max, track) => Math.max(max, timeOf(track)), 0);
  }

  function playTracks(list: DownloadedTrack[], index: number): void {
    if (!list.length) return;
    void playSongs(
      list.map((track) => songFromTrack(track.item)),
      index,
    );
  }

  async function cancel(ids: string[]): Promise<void> {
    busy = true;
    try {
      await cancelDownloads(ids);
    } finally {
      busy = false;
    }
  }

  async function cancelAll(): Promise<void> {
    await cancel(downloads.active.map((track) => track.id));
  }

  async function dismissAllFailed(): Promise<void> {
    await cancel(failed.map((track) => track.id));
  }

  async function retryFailed(): Promise<void> {
    busy = true;
    try {
      await retryDownloads(failed);
    } finally {
      busy = false;
    }
  }

  async function removeOne(track: DownloadedTrack): Promise<void> {
    await removeDownloads([track.id]);
  }

  async function removeGroup(name: string, ids: string[]): Promise<void> {
    if (!ids.length) return;
    if (!confirm(`Remove ${ids.length} downloaded ${plural(ids.length, 'song')} from ${name}?`)) {
      return;
    }
    await removeDownloads(ids);
  }

  function removeAlbum(group: DownloadGroupView): void {
    void removeGroup(group.name, group.tracks.map((track) => track.id));
  }

  function removeArtist(group: ArtistView): void {
    void removeGroup(group.name, group.tracks.map((track) => track.id));
  }

  async function openAdd(): Promise<void> {
    adding = true;
    if (playlists.length) return;
    loadingPlaylists = true;
    try {
      playlists = await auth.require().getPlaylists();
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      loadingPlaylists = false;
    }
  }

  async function pickPlaylist(playlist: Playlist): Promise<void> {
    busy = true;
    try {
      const added = await autoDownload.follow({
        type: 'playlist',
        id: playlist.id,
        name: playlist.name,
        songCount: playlist.songCount,
      });
      toast.show(
        added
          ? `Following ${playlist.name} · ${added} ${plural(added, 'song')} queued`
          : `Following ${playlist.name}`,
      );
      // Keep the sheet open so several playlists can be followed in a row.
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      busy = false;
    }
  }

  async function toggleFollow(source: { type: 'playlist' | 'album' | 'artist'; id: string }): Promise<void> {
    const entry = autoDownload.source(source.type, source.id);
    if (!entry) return;
    try {
      await autoDownload.toggle(entry);
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function unfollow(source: {
    type: 'playlist' | 'album' | 'artist';
    id: string;
    name: string;
  }): Promise<void> {
    try {
      await autoDownload.unfollow(source.type, source.id);
      toast.show(`Stopped following ${source.name}`);
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function checkNow(): Promise<void> {
    try {
      const added = await autoDownload.check(true);
      toast.show(
        added
          ? `${added} new ${plural(added, 'song')} queued`
          : 'No new songs in followed sources',
      );
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  function toggleDeleteOnUnfollow(): void {
    void settings.patch({ deleteDownloadsOnUnfollow: !settings.s.deleteDownloadsOnUnfollow });
  }

  function percentOf(track: DownloadedTrack): number {
    return Math.round(downloads.progressOf(track) * 100);
  }
</script>

<main class="screen active">
  <div class="screen-nav">
    <button class="iconbtn" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={22} />
    </button>
    <span class="nav-title">Downloads</span>
    <span class="nav-spacer"></span>
  </div>

  <section class="settings-card dl-summary">
    <div class="dl-figures">
      <div class="dl-figure-block">
        <span class="dl-figure dl-used">{formatBytes(downloads.usedBytes)}</span>
        <span class="eyebrow">Used by downloads</span>
      </div>
      <div class="dl-figure-block dl-count">
        <span class="dl-figure">{formatNumber(downloads.done.length)}</span>
        <span class="eyebrow">{plural(downloads.done.length, 'song')}</span>
      </div>
      {#if downloads.freeBytes > 0}
        <div class="dl-figure-block">
          <span class="dl-figure">{formatBytes(downloads.freeBytes)}</span>
          <span class="eyebrow">Free on device</span>
        </div>
      {/if}
    </div>
    {#if downloads.freeBytes > 0}
      <div class="storage-bar" aria-hidden="true">
        <span
          style={`width:${Math.min(
            100,
            (downloads.usedBytes / Math.max(1, downloads.usedBytes + downloads.freeBytes)) * 100,
          ).toFixed(1)}%`}
        ></span>
      </div>
    {/if}
  </section>

  <section class="settings-card dl-active">
    <div class="sec-head">
      <h2 class="h2">Active downloads</h2>
      <span class="mini-note">
        {#if downloading.length}
          {#if downloads.batchTotal > 0}
            {downloads.batchDone} of {downloads.batchTotal}
          {:else}
            {downloading.length} downloading
          {/if}
        {:else if queued.length}
          {queued.length} queued
        {:else if failed.length}
          {failed.length} failed
        {:else}
          Idle
        {/if}
      </span>
    </div>

    {#if downloads.batchTotal > 0 && downloads.active.length}
      <div class="dl-overall">
        <div class="dl-progress-head">
          <span class="track-title">Batch progress</span>
          <span class="mini-note">{downloads.batchDone} of {downloads.batchTotal}</span>
        </div>
        <div class="storage-bar dl-bar" aria-hidden="true">
          <span style={`width:${batchPercent}%`}></span>
        </div>
      </div>
    {/if}

    {#if downloading.length}
      {#each downloading as track (track.id)}
        <div class="dl-progress">
          <div class="dl-progress-head">
            <span class="track-title">{track.item.title}</span>
            <span class="dl-progress-end">
              <span class="mini-note">{percentOf(track)}%</span>
              <button
                class="track-more"
                aria-label={`Cancel ${track.item.title}`}
                title="Cancel download"
                onclick={() => cancel([track.id])}
                disabled={busy}
              >
                <Icon name="x" size={16} />
              </button>
            </span>
          </div>
          <div class="storage-bar dl-bar" aria-hidden="true">
            <span style={`width:${percentOf(track)}%`}></span>
          </div>
        </div>
      {/each}
    {:else if queued.length}
      <p class="setting-note dl-waiting">Waiting for the next download…</p>
    {/if}

    {#if queued.length}
      <div class="dl-collapse">
        <button
          class="dl-collapse-head"
          aria-expanded={showQueue}
          onclick={() => (showQueue = !showQueue)}
        >
          <span class="track-title">{queued.length} queued</span>
          <span class="mini-note">
            {showQueue ? 'Hide queue' : 'Show queue'}
            <Icon name={showQueue ? 'chevronUp' : 'chevronDown'} size={14} />
          </span>
        </button>
        {#if showQueue}
          <div class="dl-compact">
            {#each queued.slice(0, QUEUE_LIMIT) as track (track.id)}
              <div class="dl-compact-row">
                <span class="dl-compact-main">
                  <span class="dl-compact-title">{track.item.title}</span>
                  <span class="dl-compact-artist">{track.item.artist}</span>
                </span>
                <button
                  class="track-more dl-compact-x"
                  aria-label={`Cancel ${track.item.title}`}
                  title="Cancel"
                  onclick={() => cancel([track.id])}
                  disabled={busy}
                >
                  <Icon name="x" size={14} />
                </button>
              </div>
            {/each}
            {#if queued.length > QUEUE_LIMIT}
              <p class="mini-note dl-more">and {queued.length - QUEUE_LIMIT} more</p>
            {/if}
          </div>
        {/if}
      </div>
    {/if}

    {#if failed.length}
      <div class="dl-collapse dl-failed-block">
        <button
          class="dl-collapse-head"
          aria-expanded={showFailed}
          onclick={() => (showFailed = !showFailed)}
        >
          <span class="track-title">{failed.length} failed</span>
          <span class="mini-note">
            {showFailed ? 'Hide failed' : 'Show failed'}
            <Icon name={showFailed ? 'chevronUp' : 'chevronDown'} size={14} />
          </span>
        </button>
        {#if showFailed}
          <div class="dl-compact">
            {#each failed.slice(0, QUEUE_LIMIT) as track (track.id)}
              <div class="dl-compact-row">
                <span class="dl-compact-main">
                  <span class="dl-compact-title">{track.item.title}</span>
                  <span class="dl-compact-artist">{track.error || 'Failed'}</span>
                </span>
                <button
                  class="track-more dl-compact-x"
                  aria-label={`Dismiss ${track.item.title}`}
                  title="Dismiss"
                  onclick={() => cancel([track.id])}
                  disabled={busy}
                >
                  <Icon name="x" size={14} />
                </button>
              </div>
            {/each}
            {#if failed.length > QUEUE_LIMIT}
              <p class="mini-note dl-more">and {failed.length - QUEUE_LIMIT} more</p>
            {/if}
          </div>
        {/if}
        <div class="text-actions">
          <button class="text-btn accent" onclick={retryFailed} disabled={busy}>
            <Icon name="refresh" size={15} /> Retry all
          </button>
          <button class="text-btn danger" onclick={dismissAllFailed} disabled={busy}>
            Dismiss all
          </button>
        </div>
      </div>
    {/if}

    {#if downloads.active.length}
      <div class="text-actions">
        <button class="text-btn danger" onclick={cancelAll} disabled={busy}>
          Cancel all
        </button>
      </div>
    {:else if !failed.length}
      <div class="empty dl-empty">
        <Icon name="download" size={22} />
        <p>Nothing downloading. Use the download button on any album, playlist or song.</p>
      </div>
    {/if}
  </section>

  <section class="settings-card dl-follows">
    <div class="sec-head">
      <h2 class="h2">Auto-download</h2>
      <span class="mini-note">
        {autoDownload.sources.length} followed
      </span>
    </div>
    <p class="setting-note">
      New songs in followed playlists, albums and artists download when you open the app.
    </p>
    {#if autoDownload.sources.length}
      {#each autoDownload.sources as source (source.type + ':' + source.id)}
        <div class="setting-row dl-follow">
          <span class="setting-name">
            {source.name}
            <span class="mini-note dl-follow-meta">
              {titleCase(source.type)} · {source.songCount}
              {plural(source.songCount, 'song')}
            </span>
          </span>
          <span class="setting-inline">
            <button
              class="switch"
              class:on={source.enabled}
              role="switch"
              aria-checked={source.enabled}
              aria-label={`Auto-download ${source.name}`}
              onclick={() => toggleFollow(source)}
            >
              <span></span>
            </button>
            <button
              class="track-more"
              aria-label={`Stop following ${source.name}`}
              title="Stop following"
              onclick={() => unfollow(source)}
            >
              <Icon name="x" size={16} />
            </button>
          </span>
        </div>
      {/each}
    {:else}
      <div class="empty dl-empty">
        <Icon name="cloud" size={22} />
        <p>
          Follow a playlist here, or use the auto-download button on any playlist, album or artist.
        </p>
      </div>
    {/if}
    <div class="text-actions">
      <button class="text-btn accent" onclick={openAdd} disabled={busy}>
        <Icon name="plus" size={15} /> Add playlist
      </button>
      <button class="text-btn" onclick={checkNow} disabled={autoDownload.checking}>
        <Icon name="refresh" size={15} />
        {autoDownload.checking ? 'Checking…' : 'Check now'}
      </button>
    </div>
    <div class="setting-row">
      <span class="setting-name">Delete files when unfollowing</span>
      <button
        class="switch"
        class:on={settings.s.deleteDownloadsOnUnfollow}
        role="switch"
        aria-checked={settings.s.deleteDownloadsOnUnfollow}
        aria-label="Delete files when unfollowing"
        onclick={toggleDeleteOnUnfollow}
      >
        <span></span>
      </button>
    </div>
  </section>

  <div class="sec-head">
    <h2 class="h2">Downloaded</h2>
    <span class="mini-note">
      {downloads.done.length} {plural(downloads.done.length, 'song')} · {formatBytes(
        downloads.usedBytes,
      )}
    </span>
  </div>

  <div class="dl-tools">
    <input
      class="input dl-search"
      type="search"
      placeholder="Filter downloads"
      aria-label="Filter downloads"
      bind:value={query}
    />
    <select
      class="select dl-sort"
      aria-label="Sort downloads"
      value={sort}
      onchange={(event) => setSort(event.currentTarget.value)}
    >
      <option value="recent">Recent</option>
      <option value="name">Name</option>
      <option value="size">Size</option>
    </select>
  </div>

  <Segmented
    options={SEGMENTS}
    value={segment}
    onchange={(value) => (segment = value as DownloadSegment)}
    label="Downloaded view"
  />

  {#if segment === 'songs'}
    {#if songs.length}
      <div class="list">
        {#each songs as track, i (track.id)}
          <div class="track dl-row">
            <button
              class="track-hit"
              aria-label={`Play ${track.item.title}`}
              onclick={() => playTracks(songs, i)}
            >
              <Cover url={downloadCover(track)} alt="" className="s40" />
              <span class="track-main">
                <span class="track-title">{track.item.title}</span>
                <span class="track-artist">
                  {track.item.artist} · {formatBytes(track.bytes)}
                </span>
              </span>
            </button>
            <button
              class="track-more"
              aria-label={`Remove download ${track.item.title}`}
              title="Remove download"
              onclick={() => removeOne(track)}
            >
              <Icon name="trash" size={16} />
            </button>
          </div>
        {/each}
      </div>
    {:else}
      <div class="empty">
        <Icon name="download" size={24} />
        <p>{q ? 'No downloaded songs match that filter.' : 'No downloaded songs yet.'}</p>
      </div>
    {/if}
  {:else if segment === 'albums'}
    {#if albums.length}
      <div class="list">
        {#each albums as group (group.key)}
          <div class="track dl-group">
            <span class="dl-group-main">
              <span class="track-title">{group.name}</span>
              <span class="track-artist">
                {group.tracks.length} {plural(group.tracks.length, 'song')} · {formatBytes(
                  group.bytes,
                )}
              </span>
            </span>
            <button
              class="text-btn danger"
              aria-label={`Remove all ${group.name}`}
              onclick={() => removeAlbum(group)}
            >
              Remove
            </button>
          </div>
        {/each}
      </div>
    {:else}
      <div class="empty">
        <Icon name="disc" size={24} />
        <p>{q ? 'No downloaded albums match that filter.' : 'No downloaded albums yet.'}</p>
      </div>
    {/if}
  {:else if artists.length}
    <div class="list">
      {#each artists as group (group.key)}
        <div class="track dl-group">
          <span class="dl-group-main">
            <span class="track-title">{group.name}</span>
            <span class="track-artist">
              {group.tracks.length} {plural(group.tracks.length, 'song')} · {formatBytes(
                group.bytes,
              )}
            </span>
          </span>
          <button
            class="text-btn danger"
            aria-label={`Remove all ${group.name}`}
            onclick={() => removeArtist(group)}
          >
            Remove
          </button>
        </div>
      {/each}
    </div>
  {:else}
    <div class="empty">
      <Icon name="user" size={24} />
      <p>{q ? 'No downloaded artists match that filter.' : 'No downloaded artists yet.'}</p>
    </div>
  {/if}

</main>

<!-- Outside <main>: the screen scrolls, and a sheet inside it would scroll out of view. -->
<Sheet open={adding} title="Follow playlists" onclose={() => (adding = false)}>
  {#if loadingPlaylists}
    <div class="loading-row"><span class="spinner"></span> Reading playlists…</div>
  {:else if playlists.length === 0}
    <div class="empty"><Icon name="queue" size={22} /><p>No playlists on the server.</p></div>
  {:else}
    <div class="menu-actions">
      {#each playlists as playlist (playlist.id)}
        {@const following = autoDownload.isFollowing('playlist', playlist.id)}
        <button
          class="pl-row"
          disabled={following}
          onclick={() => pickPlaylist(playlist)}
        >
          <span class="grow">{playlist.name}</span>
          <span class="count">
            {playlist.songCount ?? 0} {plural(playlist.songCount ?? 0, 'song')}
          </span>
          <Icon name={following ? 'check' : 'plus'} size={16} />
        </button>
      {/each}
    </div>
  {/if}
  <div class="sheet-done">
    <button class="btn small" onclick={() => (adding = false)}>Done</button>
  </div>
</Sheet>
