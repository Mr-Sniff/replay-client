<script lang="ts">
  import { onMount } from 'svelte';
  import type { Album } from '../api/subsonic';
  import { ReplayPlayer } from '../native/player';
  import type { RemoteSession } from '../native/player';
  import { friendlyError } from '../api/subsonic';
  import { cacheReady } from '../api/cache';
  import { auth } from '../stores/auth.svelte';
  import { player } from '../stores/player.svelte';
  import { plays } from '../stores/plays.svelte';
  import { settings } from '../stores/settings.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { downloadCover, downloads } from '../stores/downloads.svelte';
  import { albumArt } from '../api/art';
  import { clock, plural, weekStart } from '../format';
  import { isToday, playsSince, sumMs } from '../plays';
  import { DotMatrix } from '../dots/DotMatrix';
  import { levels } from '../dots/levels.svelte';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';

  let recent = $state<Album[]>([]);
  let frequent = $state<Album[]>([]);
  let newest = $state<Album[]>([]);
  let random = $state<Album[]>([]);
  let loading = $state(true);
  let error = $state('');
  let remoteSession = $state<RemoteSession | null>(null);

  let heroCanvas = $state<HTMLCanvasElement | null>(null);
  let matrix: DotMatrix | null = null;
  let heroWantsLevels = false;

  const offline = $derived(!player.network.online);
  const current = $derived(player.state.current);
  const all = $derived(plays.merged(player.currentPlay));
  const today = $derived(all.filter((p) => isToday(p.start)));
  const week = $derived(playsSince(all, weekStart()));
  const todayMs = $derived(sumMs(today));
  const weekMs = $derived(sumMs(week));
  const todayMinutes = $derived(Math.round(todayMs / 60000));
  const weekLabel = $derived.by(() => {
    if (weekMs < 60000) return '0 min';
    if (weekMs < 3600000) return `${Math.round(weekMs / 60000)} min`;
    const h = Math.floor(weekMs / 3600000);
    const m = Math.round((weekMs % 3600000) / 60000);
    return m ? `${h} h ${m} min` : `${h} h`;
  });

  const lastPlay = $derived(all.find((play) => play.end !== null) ?? null);
  const remoteNow = $derived(remoteSession?.current ?? null);
  const remoteDevice = $derived(remoteSession?.deviceName ?? '');
  const heroAlbum = $derived(
    current
      ? null
      : ((lastPlay
          ? recent.find(
              (album) =>
                album.name === lastPlay.track.album && album.artist === lastPlay.track.artist,
            )
          : null) ??
          recent[0] ??
          newest[0] ??
          random[0] ??
          frequent[0]),
  );
  const greeting = $derived.by(() => {
    const hour = new Date().getHours();
    if (hour < 5) return 'Still up';
    if (hour < 12) return 'Good morning';
    if (hour < 18) return 'Good afternoon';
    return 'Good evening';
  });
  const date = new Date()
    .toLocaleDateString('en-GB', { weekday: 'long', day: 'numeric', month: 'long' })
    .toUpperCase();

  const heroUrl = $derived(current?.coverUrl || albumArt(heroAlbum, 600));
  const heroKey = $derived(current?.albumId || heroAlbum?.id || 'home');

  const contAlbum = $derived(
    current
      ? (recent.find((album) => album.id === current.albumId) ??
          ({ id: current.albumId ?? '', name: current.album, artist: current.artist } as Album))
      : lastPlay
        ? (recent.find(
            (album) =>
              album.name === lastPlay.track.album && album.artist === lastPlay.track.artist,
          ) ?? heroAlbum)
        : heroAlbum,
  );
  const contTitle = $derived(current?.title ?? lastPlay?.track.title ?? heroAlbum?.name ?? '');
  const contCover = $derived(current?.coverUrl || albumArt(contAlbum, 200));
  const contMeta = $derived.by(() => {
    if (current) {
      return `${clock(player.state.positionMs)} of ${clock(player.state.durationMs || current.durationMs)} · ${current.artist}`;
    }
    if (lastPlay) {
      return `${clock(lastPlay.msPlayed)} of ${clock(lastPlay.track.durationMs)} · ${lastPlay.track.artist}`;
    }
    if (contAlbum) return `${contAlbum.artist ?? 'Unknown artist'} · ${contAlbum.songCount ?? 0} tracks`;
    return '';
  });

  const summary = $derived(
    todayMs >= 60000
      ? `${todayMinutes} min today · ${today.length} ${plural(today.length, 'play')}`
      : today.length
        ? `${today.length} ${plural(today.length, 'play')} today`
        : 'Nothing played yet today',
  );

  const observation = $derived.by(() => {
    const past = today.filter((p) => p.end !== null);
    const idle = past.find((p) => p.reasonEnd === 'pause-timeout');
    if (idle) return `${idle.track.title} waited out a 30-minute pause. We kept the light on.`;
    const skips = past.filter((p) => p.msPlayed < 30000 && p.reasonEnd === 'fwdbtn');
    const byAlbum = new Map<string, number>();
    skips.forEach((s) => byAlbum.set(s.track.album, (byAlbum.get(s.track.album) ?? 0) + 1));
    const top = [...byAlbum.entries()].sort((a, b) => b[1] - a[1])[0];
    if (top && top[1] >= 2) return `${top[1]} skips from ${top[0]} today. It's not the album; it's the mood.`;
    const finished = past.filter((p) => p.reasonEnd === 'trackdone');
    if (skips.length === 0 && past.length > 2) {
      return `${past.length} plays today, not a single skip. Either patience or a very good queue.`;
    }
    if (finished.length >= 3) return `${finished.length} songs made it to the end today. The skip button is getting dusty.`;
    return 'Nothing skipped yet today. The queue is doing the work.';
  });

  onMount(() => {
    levels.init();
    if (heroCanvas) {
      matrix = new DotMatrix({
        canvas: heroCanvas,
        spacing: 8,
        motion: settings.s.backgroundMotion,
        onVisibility: (visible) => {
          heroWantsLevels = visible;
          if (visible) levels.request();
          else levels.release();
        },
      });
      matrix.setPlaying(player.state.playing);
      if (heroUrl) void matrix.setCover(heroUrl, heroKey);
    }
    void load();
    void checkRemote();
    return () => {
      matrix?.destroy();
      matrix = null;
      if (heroWantsLevels) levels.release();
      heroWantsLevels = false;
    };
  });

  $effect(() => {
    if (!matrix) return;
    if (heroUrl) void matrix.setCover(heroUrl, heroKey);
  });

  // Now playing is an overlay: the Home canvas stays in the DOM beneath it, so the
  // IntersectionObserver still calls it visible. Suspend it explicitly while the overlay is up or
  // while Home is transitioning out to another screen. DotMatrix handles document visibility
  // (window hidden) and the IntersectionObserver handles being scrolled away.
  $effect(() => {
    matrix?.setSuspended(ui.nowOpen || !ui.isHomeTab);
  });

  $effect(() => {
    matrix?.setMotion(settings.s.backgroundMotion);
  });

  $effect(() => {
    matrix?.setPlaying(player.state.playing);
  });

  $effect(() => {
    const frame = levels.levels;
    matrix?.setLevels(frame);
  });

  let lastOnline = player.network.online;
  $effect(() => {
    const online = player.network.online;
    if (online && !lastOnline) void load();
    lastOnline = online;
  });

  /* Another device playing in the last 10 minutes while this one is idle: offer a takeover. */
  async function checkRemote(): Promise<void> {
    if (player.state.playing) {
      remoteSession = null;
      return;
    }
    try {
      const { sessions } = await ReplayPlayer.getSessions();
      const cutoff = Date.now() - 10 * 60 * 1000;
      remoteSession =
        sessions.find(
          (session) =>
            session.playing &&
            session.current &&
            Date.parse(session.updatedAt || '') >= cutoff,
        ) ?? null;
    } catch {
      remoteSession = null;
    }
  }

  async function continueRemote(): Promise<void> {
    const session = remoteSession;
    if (!session) return;
    try {
      await ReplayPlayer.takeover({ deviceId: session.deviceId });
      remoteSession = null;
      ui.openNowPlaying();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  let wasPlaying = false;
  $effect(() => {
    const playing = player.state.playing;
    const stopped = wasPlaying && !playing;
    wasPlaying = playing;
    if (playing) remoteSession = null;
    if (!stopped) return () => undefined;
    const timer = setTimeout(() => void checkRemote(), 1500);
    return () => clearTimeout(timer);
  });

  async function load(): Promise<void> {
    error = '';
    const client = auth.require();
    // The cache mirror loads once at startup; wait for it so the shelves can paint before the network.
    loading = true;
    await cacheReady;
    // Album lists are cached by the client: paint the shelves from cache before the network.
    const cachedShelves = [
      client.peekAlbumList2('recent', { size: 12 }),
      client.peekAlbumList2('frequent', { size: 12 }),
      client.peekAlbumList2('newest', { size: 12 }),
      client.peekAlbumList2('random', { size: 12 }),
    ];
    if (cachedShelves[0]) recent = cachedShelves[0];
    if (cachedShelves[1]) frequent = cachedShelves[1];
    if (cachedShelves[2]) newest = cachedShelves[2];
    if (cachedShelves[3]) random = cachedShelves[3];
    const fromCache = cachedShelves.some(Boolean);
    loading = !fromCache;

    const results = await Promise.allSettled([
      client.getAlbumList2('recent', { size: 12 }),
      client.getAlbumList2('frequent', { size: 12 }),
      client.getAlbumList2('newest', { size: 12 }),
      client.getAlbumList2('random', { size: 12 }),
      plays.init(),
    ]);
    const [r, f, n, rnd] = results;
    let failed = 0;
    if (r.status === 'fulfilled') recent = r.value;
    else failed++;
    if (f.status === 'fulfilled') frequent = f.value;
    else failed++;
    if (n.status === 'fulfilled') newest = n.value;
    else failed++;
    if (rnd.status === 'fulfilled') random = rnd.value;
    else failed++;
    if (failed === 4) {
      // A failed refresh keeps the cached shelves; only an empty screen gets the error page.
      if (fromCache) {
        console.warn('Could not refresh the home shelves', r.status === 'rejected' ? r.reason : undefined);
      } else {
        error =
          r.status === 'rejected'
            ? friendlyError(r.reason)
            : "The library couldn't be loaded. Check your connection.";
      }
    }
    loading = false;
  }

  async function resume(): Promise<void> {
    if (current) {
      if (!player.state.playing) {
        try {
          await ReplayPlayer.play();
        } catch (err) {
          toast.error(friendlyError(err));
          return;
        }
      }
      ui.openNowPlaying();
      return;
    }
    if (lastPlay && contAlbum) {
      await playAlbum(contAlbum, lastPlay.track.navidromeId);
      return;
    }
    await playAlbum(contAlbum ?? heroAlbum);
  }

  async function playAlbum(album: Album | null | undefined, startTrackId?: string): Promise<void> {
    if (!album) return;
    try {
      const full = album.song?.length ? album : await auth.require().getAlbum(album.id);
      const songs = full.song ?? [];
      if (!songs.length) return;
      let startIndex = 0;
      if (startTrackId) {
        const at = songs.findIndex((song) => song.id === startTrackId);
        if (at >= 0) startIndex = at;
      }
      await ReplayPlayer.setQueue({
        items: songs.map((song) => auth.require().toTrackItem(song)),
        startIndex: Math.round(startIndex),
        reason: 'clickrow',
        context: { type: 'home', id: full.id, name: full.name },
      });
      ui.openNowPlaying();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function playOffline(): Promise<void> {
    const items = downloads.groups.flatMap((group) => group.tracks.map((track) => track.item));
    if (!items.length) {
      toast.error('Nothing downloaded to play offline yet.');
      return;
    }
    try {
      await ReplayPlayer.setQueue({ items, startIndex: 0, reason: 'clickrow', context: { type: 'library', name: 'Downloads' } });
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }
</script>

<main class="screen active">
  <header class="home-hero">
    <canvas class="hero-art" bind:this={heroCanvas} aria-hidden="true"></canvas>
    <div class="hero-scrim"></div>
    <button class="iconbtn soft home-gear" aria-label="Settings" onclick={() => ui.openSettings()}>
      <Icon name="settings" size={20} />
    </button>
    <div class="shead">
      <span class="eyebrow">{date}</span>
      <h1 class="h1">{greeting}</h1>
      <p class="hero-time"><b>{weekLabel}</b><span>this week</span></p>
      <p class="hero-sub">{summary}</p>
    </div>
  </header>

  {#if offline}
    <div class="offline-banner">
      <Icon name="offline" size={17} />
      <span>Offline — playing from downloads</span>
      <button class="text-btn" onclick={playOffline}>Play</button>
    </div>
  {/if}

  {#if remoteNow}
    <button
      class="remote-card"
      aria-label={`Continue ${remoteNow.title} from ${remoteDevice}`}
      onclick={continueRemote}
    >
      <span class="remote-icon"><Icon name="devices" size={16} /></span>
      <span class="remote-text">
        <span class="eyebrow">Playing on {remoteDevice}</span>
        <span class="remote-title">
          {remoteNow.title}
          {#if remoteNow.artist} · {remoteNow.artist}{/if}
        </span>
      </span>
      <span class="remote-action">Continue here</span>
    </button>
  {/if}

  {#if current || lastPlay || heroAlbum}
    <button
      class="cont"
      aria-label={current || lastPlay ? `Continue listening to ${contTitle}` : `Play ${contTitle}`}
      onclick={resume}
    >
      <Cover url={contCover} alt="" />
      <span class="cont-info">
        <span class="eyebrow">{current || lastPlay ? 'Continue listening' : 'Pick up here'}</span>
        <span class="cont-title">{contTitle}</span>
        <span class="cont-meta">{contMeta}</span>
      </span>
      <span class="cont-play"><Icon name={player.state.playing ? 'pause' : 'play'} size={20} /></span>
    </button>
  {/if}

  {#if loading}
    <div class="loading-row"><span class="spinner"></span> Reading the shelves…</div>
  {:else if error && !offline}
    <div class="error-box">
      {error}
      <button class="text-btn accent" onclick={load}>Try again</button>
    </div>
  {/if}

  {#if recent.length}
    <div class="sec-head"><h2 class="h2">Recently played</h2><span class="mini-note">{recent.length} albums</span></div>
    <div class="hrow">
      {#each recent as album, i (album.id)}
        <button class="tile stagger-item" style:--stagger={i < 12 ? i : 0} aria-label={`${album.name} by ${album.artist ?? ''}`} onclick={() => ui.openAlbum(album.id)}>
          <Cover url={albumArt(album, 300)} alt="" />
          <span class="tile-title">{album.name}</span>
          <span class="tile-artist">{album.artist ?? 'Unknown artist'}</span>
        </button>
      {/each}
    </div>
  {/if}

  {#if frequent.length}
    <div class="sec-head"><h2 class="h2">Most played</h2><span class="mini-note">All time</span></div>
    <div class="hrow">
      {#each frequent as album, i (album.id)}
        <button class="tile stagger-item" style:--stagger={i < 12 ? i : 0} aria-label={`${album.name} by ${album.artist ?? ''}`} onclick={() => ui.openAlbum(album.id)}>
          <Cover url={albumArt(album, 300)} alt="" />
          <span class="tile-title">{album.name}</span>
          <span class="tile-artist">{album.artist ?? 'Unknown artist'}</span>
        </button>
      {/each}
    </div>
  {/if}

  {#if newest.length}
    <div class="sec-head"><h2 class="h2">Newly added</h2><span class="mini-note">Fresh in the library</span></div>
    <div class="hrow">
      {#each newest as album, i (album.id)}
        <button class="tile stagger-item" style:--stagger={i < 12 ? i : 0} aria-label={`${album.name} by ${album.artist ?? ''}`} onclick={() => ui.openAlbum(album.id)}>
          <Cover url={albumArt(album, 300)} alt="" />
          <span class="tile-title">{album.name}</span>
          <span class="tile-artist">{album.artist ?? 'Unknown artist'}</span>
        </button>
      {/each}
    </div>
  {/if}

  {#if random.length}
    <div class="sec-head"><h2 class="h2">Random</h2><span class="mini-note">Roll the dice</span></div>
    <div class="hrow">
      {#each random as album, i (album.id)}
        <button class="tile stagger-item" style:--stagger={i < 12 ? i : 0} aria-label={`${album.name} by ${album.artist ?? ''}`} onclick={() => ui.openAlbum(album.id)}>
          <Cover url={albumArt(album, 300)} alt="" />
          <span class="tile-title">{album.name}</span>
          <span class="tile-artist">{album.artist ?? 'Unknown artist'}</span>
        </button>
      {/each}
    </div>
  {/if}

  <div class="obs">
    <span class="eyebrow">Noticed</span>
    <p>{observation}</p>
  </div>

  {#if offline && downloads.groups.length}
    <div class="sec-head"><h2 class="h2">Downloaded</h2><span class="mini-note">{downloads.groups.length} groups</span></div>
    <div class="hrow">
      {#each downloads.groups as group (group.key)}
        <button class="tile" onclick={() => playOffline()}>
          <Cover url={downloadCover(group.tracks[0])} alt="" />
          <span class="tile-title">{group.name}</span>
          <span class="tile-artist">{group.tracks.length} {plural(group.tracks.length, 'song')}</span>
        </button>
      {/each}
    </div>
  {/if}
</main>
