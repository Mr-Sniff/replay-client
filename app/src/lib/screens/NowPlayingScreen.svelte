<script lang="ts">
  import { ReplayPlayer } from '../native/player';
  import type { StructuredLyrics } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { player } from '../stores/player.svelte';
  import { auth } from '../stores/auth.svelte';
  import { library } from '../stores/library.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { applyCoverUrl } from '../fluid';
  import { clock } from '../format';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';
  import QueueSheet from '../components/QueueSheet.svelte';

  let showLyrics = $state(false);
  let showQueue = $state(false);
  let lyrics = $state<StructuredLyrics[]>([]);
  let lyricsLoading = $state(false);
  let dragging = $state(false);
  let dragMs = $state(0);
  let loadedLyricsFor = '';
  let lastCoverUrl = '';
  let lyricsToken = 0;
  let lyricsBox: HTMLDivElement | null = $state(null);
  let lastScrolled = -1;

  const current = $derived(player.state.current);
  const duration = $derived(player.state.durationMs || current?.durationMs || 0);
  const shownMs = $derived(dragging ? dragMs : player.state.positionMs);
  const starred = $derived(
    current ? library.isStarred(current.id, Boolean(current.starred)) : false,
  );

  const activeLyrics = $derived(
    lyrics.find((entry) => entry.synced) ?? lyrics[0] ?? null,
  );

  const activeLine = $derived.by(() => {
    const entry = activeLyrics;
    if (!entry || !entry.synced) return -1;
    const offset = entry.offset ?? 0;
    const t = player.state.positionMs + offset;
    let found = -1;
    entry.line.forEach((line, index) => {
      if (line.start !== undefined && line.start <= t) found = index;
    });
    return found;
  });

  $effect(() => {
    const track = current;
    if (!track) return;
    if (track.id === loadedLyricsFor) return;
    loadedLyricsFor = track.id;
    void loadLyrics(track.id);
  });

  $effect(() => {
    const url = current?.coverUrl ?? '';
    if (url && url !== lastCoverUrl) {
      lastCoverUrl = url;
      applyCoverUrl(url, 'albums');
    }
  });

  $effect(() => {
    const index = activeLine;
    if (!showLyrics || index < 0 || index === lastScrolled) return;
    lastScrolled = index;
    const box = lyricsBox;
    if (!box) return;
    const line = box.querySelector<HTMLElement>(`[data-line="${index}"]`);
    if (!line) return;
    const top = line.offsetTop - box.clientHeight / 2 + line.clientHeight / 2;
    box.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  });

  async function loadLyrics(trackId: string): Promise<void> {
    const token = ++lyricsToken;
    lastScrolled = -1;
    lyricsLoading = true;
    lyrics = [];
    try {
      const client = auth.client;
      const found = client ? await client.getLyricsBySongId(trackId) : [];
      if (token === lyricsToken) lyrics = found;
    } catch {
      if (token === lyricsToken) lyrics = [];
    } finally {
      if (token === lyricsToken) lyricsLoading = false;
    }
  }

  function toggleLyrics(): void {
    showLyrics = !showLyrics;
    lastScrolled = -1;
  }

  function onSeekInput(event: Event): void {
    const value = Number((event.currentTarget as HTMLInputElement).value);
    dragging = true;
    dragMs = value;
  }

  function onSeekCommit(event: Event): void {
    const value = Number((event.currentTarget as HTMLInputElement).value);
    dragging = false;
    void ReplayPlayer.seekTo({ positionMs: value });
  }

  async function toggleStar(): Promise<void> {
    if (!current) return;
    try {
      const client = auth.require();
      if (starred) await client.unstar({ id: current.id });
      else await client.star({ id: current.id });
      current.starred = !starred;
      library.setStar(current.id, !starred);
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function cycleRepeat(): Promise<void> {
    const next = player.state.repeat === 'off' ? 'all' : player.state.repeat === 'all' ? 'one' : 'off';
    try {
      await ReplayPlayer.setRepeat({ mode: next });
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function toggleShuffle(): Promise<void> {
    try {
      await ReplayPlayer.setShuffle({ enabled: !player.state.shuffle });
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  function seekTo(line: { start?: number }): void {
    if (line.start === undefined) return;
    void ReplayPlayer.seekTo({ positionMs: Math.max(0, line.start) });
  }
</script>

<main class="now-screen">
  <div class="now-top">
    <button class="icon-btn" aria-label="Close now playing" onclick={() => ui.back()}>
      <Icon name="chevronDown" size={20} />
    </button>
    <div class="now-context">
      <span class="kicker">Now playing</span>
      <span class="now-source">
        {player.state.fromDownload ? 'From download' : 'Streaming'}
        {#if player.state.shuffle} · shuffled{/if}
      </span>
    </div>
    <button class="icon-btn" aria-label="Queue" onclick={() => (showQueue = true)}>
      <Icon name="queue" size={19} />
    </button>
  </div>

  {#if !current}
    <div class="now-empty">
      <p class="kicker">Nothing playing</p>
      <h1 class="detail-title">Silence.</h1>
      <p class="hero-line">Pick an album and this screen fills itself.</p>
      <button class="btn" onclick={() => ui.back()}>Go back</button>
    </div>
  {:else}
    <div class="now-body">
      {#if showLyrics}
        <div class="lyrics-panel">
          <div class="lyrics-head">
            <span class="kicker">{activeLyrics?.displayTitle ?? current.title}</span>
            <button class="text-btn" onclick={toggleLyrics}>Cover</button>
          </div>
          {#if lyricsLoading}
            <div class="loading-row"><span class="spinner"></span> Looking for lyrics…</div>
          {:else if activeLyrics}
            <div class="lyrics-scroll" bind:this={lyricsBox}>
              {#each activeLyrics.line as line, i (i)}
                <button
                  class="lyric-line"
                  class:active={i === activeLine}
                  class:synced={activeLyrics.synced}
                  data-line={i}
                  onclick={() => seekTo(line)}
                >
                  {line.value || '·'}
                </button>
              {/each}
            </div>
          {:else}
            <p class="muted-line">No lyrics for this song on the server.</p>
          {/if}
        </div>
      {:else}
        <Cover url={current.coverUrl} alt="" className="now-cover" eager />
        <div class="now-titles">
          <h1 class="now-title glow">{current.title}</h1>
          <button class="now-artist" onclick={() => current.artistId && ui.openArtist(current.artistId)}>
            {current.artist}
          </button>
          {#if current.album}
            <button class="now-album" onclick={() => current.albumId && ui.openAlbum(current.albumId)}>
              {current.album}
            </button>
          {/if}
        </div>
      {/if}

      <div class="now-seek">
        <input
          class="range"
          type="range"
          min="0"
          max={Math.max(1, duration)}
          step="1000"
          value={Math.min(shownMs, Math.max(1, duration))}
          oninput={onSeekInput}
          onchange={onSeekCommit}
          aria-label="Seek"
        />
        <div class="seek-times">
          <span>{clock(shownMs)}</span>
          <span>{clock(duration)}</span>
        </div>
      </div>

      <div class="now-controls">
        <button
          class="ctrl"
          class:on={player.state.shuffle}
          aria-label="Shuffle"
          onclick={toggleShuffle}
        >
          <Icon name="shuffle" size={20} />
        </button>
        <button class="ctrl" aria-label="Previous" onclick={() => void ReplayPlayer.previous()}>
          <Icon name="prev" size={24} />
        </button>
        <button
          class="ctrl-main"
          aria-label={player.state.playing ? 'Pause' : 'Play'}
          onclick={() => void ReplayPlayer.toggle()}
        >
          <Icon name={player.state.playing ? 'pause' : 'play'} size={28} />
        </button>
        <button class="ctrl" aria-label="Next" onclick={() => void ReplayPlayer.next()}>
          <Icon name="next" size={24} />
        </button>
        <button
          class="ctrl"
          class:on={player.state.repeat !== 'off'}
          aria-label={`Repeat: ${player.state.repeat}`}
          onclick={cycleRepeat}
        >
          <Icon name="repeat" size={20} />
          {#if player.state.repeat === 'one'}<span class="repeat-one">1</span>{/if}
        </button>
      </div>

      <div class="now-extras">
        <button class="ctrl small" class:on={starred} aria-label="Star" onclick={toggleStar}>
          <Icon name={starred ? 'heartFilled' : 'heart'} size={19} />
        </button>
        <button class="text-btn" onclick={toggleLyrics}>
          <Icon name="lyrics" size={16} /> {showLyrics ? 'Cover' : 'Lyrics'}
        </button>
        <button class="text-btn" onclick={() => (showQueue = true)}>
          <Icon name="queue" size={16} /> Queue
        </button>
      </div>

      {#if player.state.error}
        <p class="now-error">{player.state.error}</p>
      {/if}
    </div>
  {/if}
</main>

<QueueSheet open={showQueue} onclose={() => (showQueue = false)} />
