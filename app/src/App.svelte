<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { auth } from './lib/stores/auth.svelte';
  import { settings } from './lib/stores/settings.svelte';
  import { player } from './lib/stores/player.svelte';
  import { downloads } from './lib/stores/downloads.svelte';
  import { plays } from './lib/stores/plays.svelte';
  import { libraryData } from './lib/stores/library-data.svelte';
  import { ui } from './lib/stores/ui.svelte';
  import { applyPlayerConfig } from './lib/config';
  import { friendlyError } from './lib/api/subsonic';
  import { toast } from './lib/stores/toast.svelte';
  import { applyPalette, fallbackPalette } from './lib/color';
  import { levels } from './lib/dots/levels.svelte';
  import LoginScreen from './lib/screens/LoginScreen.svelte';
  import HomeScreen from './lib/screens/HomeScreen.svelte';
  import LibraryScreen from './lib/screens/LibraryScreen.svelte';
  import SearchScreen from './lib/screens/SearchScreen.svelte';
  import ActivityScreen from './lib/screens/ActivityScreen.svelte';
  import SettingsScreen from './lib/screens/SettingsScreen.svelte';
  import AlbumScreen from './lib/screens/AlbumScreen.svelte';
  import ArtistScreen from './lib/screens/ArtistScreen.svelte';
  import PlaylistScreen from './lib/screens/PlaylistScreen.svelte';
  import DiagnosticsScreen from './lib/screens/DiagnosticsScreen.svelte';
  import NowPlayingScreen from './lib/screens/NowPlayingScreen.svelte';
  import MiniBar from './lib/components/MiniBar.svelte';
  import TabBar from './lib/components/TabBar.svelte';
  import SongMenu from './lib/components/SongMenu.svelte';
  import Toasts from './lib/components/Toasts.svelte';

  let booted = $state(false);

  onMount(() => {
    ui.init();
    levels.init();
    applyPalette(fallbackPalette('replay'));
    void bootstrap();
  });

  async function bootstrap(): Promise<void> {
    try {
      await Promise.all([settings.init(), auth.init()]);
      await downloads.init();
      await player.init();
    } finally {
      booted = true;
    }
  }

  // Push settings / login changes to the native player.
  $effect(() => {
    const ready = settings.ready;
    const revision = settings.rev;
    const session = auth.session;
    if (!booted || !ready || !session) return;
    void revision;
    void applyPlayerConfig().catch((err) => toast.error(friendlyError(err)));
  });

  // Switching accounts must not show the previous server's library.
  let lastSession = '';
  $effect(() => {
    const session = auth.session;
    const key = session ? `${session.server}|${session.user}` : '';
    if (key === lastSession) return;
    lastSession = key;
    libraryData.reset();
    ui.librarySegment = 'playlists';
  });

  // Closed play records join the shared listening log immediately. ingest() reads and writes the
  // plays store, so keep those reads out of this effect's dependencies or it re-triggers forever.
  $effect(() => {
    const version = player.playsVersion;
    if (!version) return;
    const play = player.currentPlay;
    if (!play) return;
    untrack(() => plays.ingest(play));
  });

  // Playback errors (ExoPlayer failures, blocked autoplay, a dead service) must be visible.
  let lastPlayerError = '';
  $effect(() => {
    const error = player.state.error;
    if (!error) {
      lastPlayerError = '';
      return;
    }
    if (error === lastPlayerError) return;
    lastPlayerError = error;
    toast.error(error);
  });
</script>

{#if !booted}
  <div class="boot-screen">
    <div class="boot-mark">
      <svg viewBox="0 0 32 32" width="46" height="46" fill="none" aria-hidden="true">
        <path d="M16 5.5a10.5 10.5 0 1 1-10.3 12.5" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" />
        <path d="M5.2 12v5.8h5.8" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />
        <circle cx="16" cy="16" r="2.6" fill="currentColor" />
      </svg>
    </div>
    <p class="boot-word">Replay</p>
    <span class="spinner"></span>
  </div>
{:else if !auth.session}
  <LoginScreen />
{:else}
  <div class="app-shell">
    {#if ui.route.kind === 'tab'}
      {#if ui.route.tab === 'home'}
        <HomeScreen />
      {:else if ui.route.tab === 'search'}
        <SearchScreen />
      {:else if ui.route.tab === 'library'}
        <LibraryScreen />
      {:else if ui.route.tab === 'activity'}
        <ActivityScreen />
      {/if}
    {:else if ui.route.kind === 'album'}
      <AlbumScreen id={ui.route.id} />
    {:else if ui.route.kind === 'artist'}
      <ArtistScreen id={ui.route.id} />
    {:else if ui.route.kind === 'playlist'}
      <PlaylistScreen id={ui.route.id} />
    {:else if ui.route.kind === 'settings'}
      <SettingsScreen />
    {:else if ui.route.kind === 'diagnostics'}
      <DiagnosticsScreen />
    {/if}

    {#if ui.showDock}
      <div class="dock">
        <MiniBar />
        <TabBar />
      </div>
    {/if}

    {#if ui.nowOpen}
      <NowPlayingScreen />
    {/if}

    <SongMenu />
  </div>
  <Toasts />
{/if}
