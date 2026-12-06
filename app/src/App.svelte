<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { cubicOut } from 'svelte/easing';
  import { Capacitor } from '@capacitor/core';
  import { App as CapacitorApp } from '@capacitor/app';
  import { auth } from './lib/stores/auth.svelte';
  import { settings } from './lib/stores/settings.svelte';
  import { player } from './lib/stores/player.svelte';
  import { downloads } from './lib/stores/downloads.svelte';
  import { autoDownload } from './lib/stores/auto-download.svelte';
  import { updates } from './lib/stores/updates.svelte';
  import { plays } from './lib/stores/plays.svelte';
  import { libraryData } from './lib/stores/library-data.svelte';
  import { ui, type NavDirection } from './lib/stores/ui.svelte';
  import { applyPlayerConfig } from './lib/config';
  import { friendlyError } from './lib/api/subsonic';
  import { toast } from './lib/stores/toast.svelte';
  import { applyPalette, fallbackPalette } from './lib/color';
  import { coverArt } from './lib/api/art';
  import { applyTintFromCover } from './lib/images';
  import { levels } from './lib/dots/levels.svelte';
  import { runBack } from './lib/stores/back.svelte';
  import { isDesktop } from './lib/desktop';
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
  import DownloadsScreen from './lib/screens/DownloadsScreen.svelte';
  import NowPlayingScreen from './lib/screens/NowPlayingScreen.svelte';
  import MiniBar from './lib/components/MiniBar.svelte';
  import TabBar from './lib/components/TabBar.svelte';
  import DesktopSidebar from './lib/components/DesktopSidebar.svelte';
  import DesktopPlayerBar from './lib/components/DesktopPlayerBar.svelte';
  import DesktopShortcuts from './lib/components/DesktopShortcuts.svelte';
  import SongMenu from './lib/components/SongMenu.svelte';
  import PlaylistMembershipSheet from './lib/components/PlaylistMembershipSheet.svelte';
  import DevicesSheet from './lib/components/DevicesSheet.svelte';
  import CastSheet from './lib/components/CastSheet.svelte';
  import FirewallSheet from './lib/components/FirewallSheet.svelte';
  import Toasts from './lib/components/Toasts.svelte';
  import AppUpdateBanner from './lib/components/AppUpdateBanner.svelte';

  let booted = $state(false);

  function reducedMotion(): boolean {
    try {
      return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    } catch {
      return false;
    }
  }

  /** Tab switches crossfade; pushed pages come in from the right, popped pages leave to the right. */
  function screenIn(
    _node: HTMLElement,
    { direction = 'push' as NavDirection }: { direction?: NavDirection } = {},
  ) {
    const x = direction === 'push' ? 56 : direction === 'back' ? -28 : 0;
    const duration = reducedMotion() ? 0 : direction === 'tab' ? 160 : 220;
    return {
      duration,
      easing: cubicOut,
      css: (t: number) =>
        `transform: translateX(${((1 - t) * x).toFixed(2)}px); opacity: ${
          direction === 'tab' ? t : Math.min(1, t * 1.7).toFixed(3)
        };`,
    };
  }

  function screenOut(
    _node: HTMLElement,
    { direction = 'push' as NavDirection }: { direction?: NavDirection } = {},
  ) {
    const duration = reducedMotion() ? 0 : direction === 'tab' ? 140 : 200;
    return {
      duration,
      easing: cubicOut,
      css: (t: number) => {
        if (direction === 'tab') return `opacity: ${t};`;
        const x = direction === 'back' ? `${(1 - t) * 100}%` : `${-(1 - t) * 32}px`;
        return `transform: translateX(${x}); opacity: ${Math.min(1, t * 1.4).toFixed(3)};`;
      },
    };
  }

  /** Now playing slides up on open and mirrors it by sliding down on close. */
  function slideUp(_node: HTMLElement, { duration = 260 } = {}) {
    return {
      duration: reducedMotion() ? 0 : duration,
      easing: cubicOut,
      css: (t: number) => `transform: translateY(${((1 - t) * 100).toFixed(2)}%);`,
    };
  }

  async function handleNativeBack(): Promise<void> {
    if (runBack()) return;
    if (ui.nowOpen) {
      ui.closeNow();
      return;
    }
    if (ui.route.kind !== 'tab') {
      ui.back();
      return;
    }
    if (ui.activeTab !== 'home') {
      ui.goHome();
      return;
    }
    try {
      await CapacitorApp.minimizeApp();
    } catch {
      // Keeping the app open is always better than exiting by accident.
    }
  }

  onMount(() => {
    ui.init();
    levels.init();
    applyPalette(fallbackPalette('replay'));
    if (isDesktop) document.body.classList.add('is-desktop');
    void bootstrap();

    let removeBack: (() => void) | undefined;
    let disposed = false;
    if (Capacitor.isNativePlatform()) {
      void CapacitorApp.addListener('backButton', () => {
        void handleNativeBack();
      })
        .then((handle) => {
          if (disposed) void handle.remove();
          else removeBack = () => void handle.remove();
        })
        .catch(() => undefined);
    }
    return () => {
      disposed = true;
      removeBack?.();
      document.body.classList.remove('is-desktop');
    };
  });

  async function bootstrap(): Promise<void> {
    try {
      await Promise.all([settings.init(), auth.init()]);
      await downloads.init();
      await autoDownload.init();
      await player.init();
      await updates.init();
      void updates.checkOnStart();
    } finally {
      booted = true;
    }
  }

  // A signed-in session turns on the auto-download foreground/30-minute checks.
  $effect(() => {
    const session = auth.session;
    if (!booted || !session) return;
    untrack(() => autoDownload.start());
  });

  // Push settings / login changes to the native player.
  $effect(() => {
    const ready = settings.ready;
    const revision = settings.rev;
    const session = auth.session;
    if (!booted || !ready || !session) return;
    void revision;
    void applyPlayerConfig()
      .then(() => updates.checkOnStart())
      .catch((err) => toast.error(friendlyError(err)));
  });

  // Switching accounts must not show the previous server's library.
  let lastSession = '';
  $effect(() => {
    const session = auth.session;
    const key = session ? `${session.server}|${session.user}` : '';
    if (key === lastSession) return;
    const switched = lastSession !== '';
    lastSession = key;
    if (!switched) return;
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

  // The accent belongs to the song that is playing, not to the page being browsed. When nothing is
  // playing we deliberately keep the last accent instead of snapping back to a page colour.
  $effect(() => {
    const current = player.state.current;
    if (!current) return;
    const url = current.coverUrl || coverArt(current.albumId ?? current.id, 800);
    applyTintFromCover(url, current.albumId ?? current.id);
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
  <div
    class="app-shell"
    class:desktop={isDesktop}
    class:sidebar-collapsed={isDesktop && ui.sidebarCollapsed}
    class:layout-docked={isDesktop && settings.s.desktopLayout === 'docked'}
  >
    {#if isDesktop}
      <DesktopSidebar />
      <DesktopShortcuts />
    {/if}
    {#key ui.routeKey}
      <div
        class="screen-host"
        in:screenIn={{ direction: ui.navDirection }}
        out:screenOut={{ direction: ui.navDirection }}
      >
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
        {:else if ui.route.kind === 'downloads'}
          <DownloadsScreen />
        {/if}
      </div>
    {/key}

    {#if isDesktop}
      {#if settings.s.desktopLayout === 'docked'}
        {#if !ui.nowOpen}
          <div class="docked-host">
            <NowPlayingScreen docked />
          </div>
        {/if}
      {:else}
        <DesktopPlayerBar />
      {/if}
    {:else if ui.showDock}
      <div class="dock">
        <MiniBar />
        <TabBar />
      </div>
    {/if}

    {#if ui.nowOpen}
      <div class="now-host" transition:slideUp>
        <NowPlayingScreen />
      </div>
    {/if}

    <SongMenu />
    <PlaylistMembershipSheet />
    <DevicesSheet />
    <CastSheet />
    <FirewallSheet />
  </div>
  <Toasts />
  <AppUpdateBanner />
{/if}
