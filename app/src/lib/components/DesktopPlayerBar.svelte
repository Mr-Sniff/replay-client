<script lang="ts">
  import { ReplayPlayer } from '../native/player';
  import { player } from '../stores/player.svelte';
  import { ui } from '../stores/ui.svelte';
  import { volumePercent, setVolumePercent } from '../volume';
  import { downloads, downloadCover } from '../stores/downloads.svelte';
  import { toast } from '../stores/toast.svelte';
  import { devicesSheet } from '../stores/devices-sheet.svelte';
  import { castSheet } from '../stores/cast-sheet.svelte';
  import { friendlyError } from '../api/subsonic';
  import { coverArt } from '../api/art';
  import { clock } from '../format';
  import Cover from './Cover.svelte';
  import DotSeek from './DotSeek.svelte';
  import Icon from './Icon.svelte';

  const current = $derived(player.state.current);
  const playing = $derived(player.state.playing);
  const position = $derived(player.state.positionMs);
  const duration = $derived(
    player.state.durationMs || (current?.durationMs ?? 0),
  );
  const sleep = $derived(
    player.state.sleep ?? { endsAtMs: null, finishSong: false, waitingForSongEnd: false },
  );
  const sleepActive = $derived(sleep.waitingForSongEnd || sleep.endsAtMs !== null);
  const localCover = $derived(
    current ? downloadCover(downloads.byId(current.id)) : '',
  );
  const coverUrl = $derived(
    localCover || current?.coverUrl || coverArt(current?.albumId ?? current?.id, 200),
  );
  const volume = $derived(volumePercent());

  let sleepNow = $state(Date.now());
  $effect(() => {
    const timer = setInterval(() => (sleepNow = Date.now()), 1000);
    return () => clearInterval(timer);
  });
  const sleepLeft = $derived(sleep.endsAtMs ? Math.max(0, sleep.endsAtMs - sleepNow) : 0);

  function openNow(tab?: 'info' | 'playback' | 'lyrics' | 'queue'): void {
    ui.openNowPlaying(tab);
  }

  async function act(run: () => Promise<void>): Promise<void> {
    try {
      await run();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  function setVolume(event: Event): void {
    setVolumePercent(Number((event.currentTarget as HTMLInputElement).value));
  }

  async function cycleRepeat(): Promise<void> {
    const mode = player.state.repeat === 'off' ? 'all' : player.state.repeat === 'all' ? 'one' : 'off';
    await act(() => ReplayPlayer.setRepeat({ mode }));
  }
</script>

<footer class="desktop-player" aria-label="Player">
  <div class="dp-track">
    <button
      class="dp-cover"
      aria-label={current ? `Open now playing: ${current.title}` : 'Open now playing'}
      onclick={() => openNow()}
    >
      {#if current}
        <Cover url={coverUrl} alt="" className="dp-art" />
      {:else}
        <span class="dp-art dp-art-empty"><Icon name="disc" size={22} /></span>
      {/if}
    </button>
    <div class="dp-meta">
      {#if current}
        <button class="dp-title" title={current.title} onclick={() => openNow()}>
          {current.title}
        </button>
        <div class="dp-sub">
          {#if current.artistId}
            <button class="dp-link" onclick={() => ui.openArtist(current.artistId ?? '')}>
              {current.artist}
            </button>
          {:else}
            <span class="dp-link-text">{current.artist}</span>
          {/if}
          {#if current.album}
            <span class="dp-dot">·</span>
            {#if current.albumId}
              <button class="dp-link" onclick={() => ui.openAlbum(current.albumId ?? '')}>
                {current.album}
              </button>
            {:else}
              <span class="dp-link-text">{current.album}</span>
            {/if}
          {/if}
        </div>
      {:else}
        <span class="dp-title dp-idle">Nothing playing</span>
        <span class="dp-sub"><span class="dp-link-text">Pick something from your library</span></span>
      {/if}
    </div>
  </div>

  <div class="dp-center">
    <div class="dp-transport">
      <button
        class="iconbtn dp-btn"
        class:on={player.state.shuffle}
        aria-pressed={player.state.shuffle}
        aria-label="Shuffle"
        onclick={() => act(() => ReplayPlayer.setShuffle({ enabled: !player.state.shuffle }))}
      >
        <Icon name="shuffle" size={18} />
      </button>
      <button class="iconbtn dp-btn" aria-label="Previous track" onclick={() => act(() => player.previous())}>
        <Icon name="prev" size={20} />
      </button>
      <button
        class="dp-play"
        aria-label={playing ? 'Pause' : 'Play'}
        onclick={() => act(() => player.toggle())}
      >
        <Icon name={playing ? 'pause' : 'play'} size={20} />
      </button>
      <button class="iconbtn dp-btn" aria-label="Next track" onclick={() => act(() => player.next())}>
        <Icon name="next" size={20} />
      </button>
      <button
        class="iconbtn dp-btn"
        class:on={player.state.repeat !== 'off'}
        aria-pressed={player.state.repeat !== 'off'}
        aria-label={`Repeat: ${player.state.repeat}`}
        onclick={cycleRepeat}
      >
        <Icon name="repeat" size={18} />
        {#if player.state.repeat === 'one'}<span class="repeat-one">1</span>{/if}
      </button>
    </div>
    <div class="dp-seekrow">
      <span class="dp-time">{clock(position)}</span>
      <span class="dp-seek"><DotSeek {position} {duration} dots={56} /></span>
      <span class="dp-time">{clock(duration)}</span>
    </div>
  </div>

  <div class="dp-right">
    {#if sleepActive}
      <span
        class="desktop-sleep"
        title={sleep.waitingForSongEnd ? 'Sleep timer: after this song' : `Sleep timer: ${clock(sleepLeft)} left`}
      >
        <Icon name="moon" size={13} />
        {sleep.waitingForSongEnd ? 'after song' : clock(sleepLeft)}
      </span>
    {/if}
    {#if current && player.state.castAvailable !== false}
      <button
        class="iconbtn dp-btn"
        class:on={player.state.cast?.active}
        aria-label="Play on"
        title={player.state.cast?.active ? `Playing on ${player.state.cast.deviceName}` : 'Play on'}
        onclick={() => castSheet.show()}
      >
        <Icon name="cast" size={18} />
      </button>
    {/if}
    <button class="iconbtn dp-btn" aria-label="Devices" title="Devices" onclick={() => devicesSheet.show()}>
      <Icon name="devices" size={18} />
    </button>
    <button class="iconbtn dp-btn" aria-label="Show lyrics" title="Lyrics" onclick={() => openNow('lyrics')}>
      <Icon name="lyrics" size={18} />
    </button>
    <button class="iconbtn dp-btn" aria-label="Show queue" title="Queue" onclick={() => openNow('queue')}>
      <Icon name="queue" size={18} />
    </button>
    <span class="dp-volume">
      <Icon name="volume" size={16} />
      <input
        class="range dp-volume-range"
        type="range"
        min="0"
        max="100"
        step="1"
        value={volume}
        aria-label="Volume"
        oninput={setVolume}
      />
    </span>
    <button class="iconbtn dp-btn dp-open" aria-label="Open now playing" title="Now playing" onclick={() => openNow()}>
      <Icon name="expand" size={18} />
    </button>
  </div>
</footer>
