<script lang="ts">
  import { onMount } from 'svelte';
  import type { Album } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import type { PlayEvent, TrackItem } from '../native/player';
  import { ReplayPlayer } from '../native/player';
  import { auth } from '../stores/auth.svelte';
  import { player } from '../stores/player.svelte';
  import { downloads, downloadCover } from '../stores/downloads.svelte';
  import { toast } from '../stores/toast.svelte';
  import { ui } from '../stores/ui.svelte';
  import { homeLine, loadPlays } from '../plays';
  import { humanDuration, plural } from '../format';
  import { shuffleSongs } from '../play';
  import CoverRail from '../components/CoverRail.svelte';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';

  let recent = $state<Album[]>([]);
  let frequent = $state<Album[]>([]);
  let newest = $state<Album[]>([]);
  let random = $state<Album[]>([]);
  let plays = $state<PlayEvent[]>([]);
  let loading = $state(true);
  let error = $state('');

  const offline = $derived(!player.network.online);
  const line = $derived(homeLine(plays));
  const groups = $derived(downloads.groups);

  const now = new Date();
  const dateline = now.toLocaleDateString('en-GB', {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
  });
  const greeting = $derived(
    now.getHours() < 5
      ? 'Late.'
      : now.getHours() < 12
        ? 'Morning.'
        : now.getHours() < 18
          ? 'Afternoon.'
          : 'Evening.',
  );

  onMount(() => {
    void load();
  });

  let lastOnline = player.network.online;
  $effect(() => {
    const online = player.network.online;
    if (online && !lastOnline) void load();
    lastOnline = online;
  });

  async function load(): Promise<void> {
    loading = true;
    error = '';
    const client = auth.require();
    const results = await Promise.allSettled([
      client.getAlbumList2('recent', { size: 12 }),
      client.getAlbumList2('frequent', { size: 12 }),
      client.getAlbumList2('newest', { size: 12 }),
      client.getAlbumList2('random', { size: 12 }),
      loadPlays(400),
    ]);
    const [r, f, n, rnd, p] = results;
    let failed = 0;
    if (r.status === 'fulfilled') recent = r.value;
    else failed++;
    if (f.status === 'fulfilled') frequent = f.value;
    else failed++;
    if (n.status === 'fulfilled') newest = n.value;
    else failed++;
    if (rnd.status === 'fulfilled') random = rnd.value;
    else failed++;
    if (p.status === 'fulfilled') plays = p.value;
    if (failed === 4) {
      error =
        r.status === 'rejected'
          ? friendlyError(r.reason)
          : "The library couldn't be loaded. Check your connection.";
    }
    loading = false;
  }

  async function playSomething(): Promise<void> {
    if (offline) {
      const items = groups.flatMap((g) => g.tracks.map((t) => t.item));
      await startQueue(items);
      return;
    }
    try {
      const songs = await auth.require().getRandomSongs(50);
      await shuffleSongs(songs);
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function startQueue(items: TrackItem[]): Promise<void> {
    if (!items.length) {
      toast.error('Nothing downloaded to play offline yet.');
      return;
    }
    try {
      await ReplayPlayer.setQueue({ items, startIndex: 0, reason: 'clickrow' });
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }
</script>

<main class="screen">
  <header class="hero">
    <p class="kicker">{dateline} · Replay Player</p>
    <h1 class="hero-title">{greeting}</h1>
    <p class="hero-line">{line}</p>
    <div class="hero-actions">
      <button class="btn" onclick={playSomething}>
        <Icon name="shuffle" size={15} /> Play something
      </button>
      <button class="text-btn" onclick={() => ui.setTab('library')}>Browse library</button>
    </div>
  </header>

  <div class="page-body">
    {#if offline}
      <div class="offline-banner">
        <Icon name="offline" size={17} />
        <span>Offline — playing from downloads</span>
      </div>
    {/if}

    {#if loading}
      <div class="loading-row"><span class="spinner"></span> Reading the shelves…</div>
    {:else if error && !offline}
      <div class="error-box">
        {error}
        <button class="text-btn accent" onclick={load}>Try again</button>
      </div>
    {/if}

    {#if offline || error}
      <section class="section">
        <div class="sec-head">
          <h2>Downloaded</h2>
          <span class="sec-meta">{groups.length} {plural(groups.length, 'album')}</span>
        </div>
        {#if groups.length === 0}
          <p class="muted-line">
            Nothing downloaded yet. Open an album or playlist and choose Download, then it plays
            here without a connection.
          </p>
        {:else}
          <div class="rail">
            {#each groups as group (group.key)}
              <button class="album-card" onclick={() => void startQueue(group.tracks.map((t) => t.item))}>
                <Cover url={downloadCover(group.tracks[0])} alt="" className="card-cover" />
                <span class="card-text">
                  <span class="card-title">{group.name}</span>
                  <span class="card-sub">
                    {group.tracks.length} {plural(group.tracks.length, 'song')} ·{' '}
                    {humanDuration(group.tracks.reduce((sum, t) => sum + t.item.durationMs, 0))}
                  </span>
                </span>
              </button>
            {/each}
          </div>
        {/if}
      </section>
    {:else}
      <CoverRail title="Recently played" albums={recent} meta="Last played first" />
      <CoverRail title="Most played" albums={frequent} meta="All time" />
      <CoverRail title="Newly added" albums={newest} meta="Fresh in the library" />
      <CoverRail title="Random" albums={random} meta="Roll the dice" />

      {#if plays.length === 0 && !loading && !error}
        <p class="muted-line end-note">
          No plays recorded yet. Start a song and the listening log begins.
        </p>
      {/if}
    {/if}
  </div>
</main>
