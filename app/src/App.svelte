<script lang="ts">
  import { onMount } from 'svelte';
  import { auth } from './lib/stores/auth.svelte';
  import { settings } from './lib/stores/settings.svelte';
  import { player } from './lib/stores/player.svelte';
  import { downloads } from './lib/stores/downloads.svelte';
  import { ui } from './lib/stores/ui.svelte';
  import { applyPlayerConfig } from './lib/config';
  import { applyTab, initFluid, setFluidScroll } from './lib/fluid';
  import { friendlyError } from './lib/api/subsonic';
  import { toast } from './lib/stores/toast.svelte';
  import LoginScreen from './lib/screens/LoginScreen.svelte';
  import HomeScreen from './lib/screens/HomeScreen.svelte';
  import LibraryScreen from './lib/screens/LibraryScreen.svelte';
  import SearchScreen from './lib/screens/SearchScreen.svelte';
  import ReplayScreen from './lib/screens/ReplayScreen.svelte';
  import SettingsScreen from './lib/screens/SettingsScreen.svelte';
  import AlbumScreen from './lib/screens/AlbumScreen.svelte';
  import ArtistScreen from './lib/screens/ArtistScreen.svelte';
  import PlaylistScreen from './lib/screens/PlaylistScreen.svelte';
  import NowPlayingScreen from './lib/screens/NowPlayingScreen.svelte';
  import LogScreen from './lib/screens/LogScreen.svelte';
  import MiniBar from './lib/components/MiniBar.svelte';
  import TabBar from './lib/components/TabBar.svelte';
  import SongMenu from './lib/components/SongMenu.svelte';
  import Toasts from './lib/components/Toasts.svelte';

  let booted = $state(false);

  onMount(() => {
    ui.init();
    void bootstrap();
    initFluid(document.getElementById('field') as HTMLCanvasElement | null);
    const onScroll = () => setFluidScroll(window.scrollY);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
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

  // push settings / login changes to the native player
  $effect(() => {
    const ready = settings.ready;
    const revision = settings.rev;
    const session = auth.session;
    if (!booted || !ready || !session) return;
    void revision;
    void applyPlayerConfig().catch((err) => toast.error(friendlyError(err)));
  });

  // one accent per section; detail pages set their own accent from the cover
  $effect(() => {
    const route = ui.route;
    if (route.kind === 'tab') {
      applyTab(route.tab);
    } else if (route.kind === 'log') {
      applyTab('replay');
    }
    // album / artist / playlist / now playing pick their accent from the cover themselves
  });
</script>

{#if !booted}
  <div class="boot-screen">
    <div class="boot-mark">
      <svg viewBox="0 0 32 32" width="46" height="46" fill="none" aria-hidden="true">
        <path
          d="M16 5.5a10.5 10.5 0 1 1-10.3 12.5"
          stroke="currentColor"
          stroke-width="2.6"
          stroke-linecap="round"
        />
        <path
          d="M5.2 12v5.8h5.8"
          stroke="currentColor"
          stroke-width="2.6"
          stroke-linecap="round"
          stroke-linejoin="round"
        />
        <circle cx="16" cy="16" r="2.6" fill="currentColor" />
      </svg>
    </div>
    <p class="boot-word">Replay</p>
    <span class="spinner"></span>
  </div>
{:else if !auth.session}
  <LoginScreen />
{:else}
  {@const route = ui.route}
  {#if route.kind === 'tab'}
    {#if route.tab === 'home'}
      <HomeScreen />
    {:else if route.tab === 'library'}
      <LibraryScreen />
    {:else if route.tab === 'search'}
      <SearchScreen />
    {:else if route.tab === 'replay'}
      <ReplayScreen />
    {:else if route.tab === 'settings'}
      <SettingsScreen />
    {/if}
  {:else if route.kind === 'album'}
    <AlbumScreen id={route.id} />
  {:else if route.kind === 'artist'}
    <ArtistScreen id={route.id} />
  {:else if route.kind === 'playlist'}
    <PlaylistScreen id={route.id} />
  {:else if route.kind === 'nowplaying'}
    <NowPlayingScreen />
  {:else if route.kind === 'log'}
    <LogScreen />
  {/if}

  {#if route.kind !== 'nowplaying'}
    <MiniBar />
    <TabBar />
    <SongMenu />
  {/if}
{/if}

<Toasts />
