<script lang="ts">
  import { onMount } from 'svelte';
  import type { Playlist } from '../api/subsonic';
  import { cacheReady } from '../api/cache';
  import { auth } from '../stores/auth.svelte';
  import { libraryData } from '../stores/library-data.svelte';
  import { ui, type Tab } from '../stores/ui.svelte';
  import Icon from './Icon.svelte';

  const NAV: { id: Tab; label: string; icon: string }[] = [
    { id: 'home', label: 'Home', icon: 'home' },
    { id: 'search', label: 'Search', icon: 'search' },
    { id: 'library', label: 'Library', icon: 'library' },
    { id: 'activity', label: 'Activity', icon: 'activity' },
  ];

  let loadingPlaylists = $state(false);
  const playlists = $derived(libraryData.playlists);

  onMount(() => {
    void loadPlaylists();
  });

  async function loadPlaylists(): Promise<void> {
    if (loadingPlaylists || libraryData.playlists.length) return;
    loadingPlaylists = true;
    try {
      const client = auth.require();
      // Wait for the cache mirror (fast after startup) instead of leaving the list blank.
      await cacheReady;
      // Show the cached list immediately, then refresh quietly in the background.
      const cachedList = client.peek<Playlist[]>('playlists');
      if (cachedList) libraryData.playlists = cachedList;
      libraryData.playlists = await client.getPlaylists();
    } catch {
      // the library screen will retry when opened
    } finally {
      loadingPlaylists = false;
    }
  }

  function go(tab: Tab, view?: 'stats' | 'log'): void {
    if (view) ui.setActivityView(view);
    ui.setTab(tab);
  }

  function openDownloads(): void {
    ui.openDownloads();
  }

  function openSettings(): void {
    ui.openSettings();
  }

  function openPlaylist(id: string): void {
    ui.openPlaylist(id);
  }

  const isTab = (tab: Tab): boolean => ui.activeTab === tab && ui.route.kind === 'tab';
</script>

<nav class="desktop-sidebar" aria-label="Desktop">
  <div class="side-head">
    <button
      class="side-logo"
      aria-label="Replay Player home"
      onclick={() => go('home')}
    >
      <svg viewBox="0 0 32 32" width="26" height="26" fill="none" aria-hidden="true">
        <path d="M16 5.5a10.5 10.5 0 1 1-10.3 12.5" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" />
        <path d="M5.2 12v5.8h5.8" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round" />
        <circle cx="16" cy="16" r="2.6" fill="currentColor" />
      </svg>
      <span class="side-word">Replay</span>
    </button>
    <button
      class="iconbtn side-collapse"
      aria-label={ui.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      title={ui.sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
      onclick={() => ui.toggleSidebar()}
    >
      <Icon name={ui.sidebarCollapsed ? 'chevronRight' : 'chevronLeft'} size={18} />
    </button>
  </div>

  <div class="side-nav">
    {#each NAV as entry (entry.id)}
      <button
        class="side-item"
        class:on={isTab(entry.id)}
        aria-current={isTab(entry.id) ? 'page' : undefined}
        onclick={() => go(entry.id)}
      >
        <Icon name={entry.icon} size={20} />
        <span class="side-label">{entry.label}</span>
      </button>
    {/each}
    <div class="side-sub">
      <button
        class="side-item sub"
        class:on={isTab('activity') && ui.activityView === 'stats'}
        onclick={() => go('activity', 'stats')}
      >
        <Icon name="stats" size={16} />
        <span class="side-label">Stats</span>
      </button>
      <button
        class="side-item sub"
        class:on={isTab('activity') && ui.activityView === 'log'}
        onclick={() => go('activity', 'log')}
      >
        <Icon name="log" size={16} />
        <span class="side-label">Log</span>
      </button>
    </div>
    <button
      class="side-item"
      class:on={ui.route.kind === 'downloads'}
      onclick={openDownloads}
    >
      <Icon name="download" size={20} />
      <span class="side-label">Downloads</span>
    </button>
    <button
      class="side-item"
      class:on={ui.route.kind === 'settings' || ui.route.kind === 'diagnostics'}
      onclick={openSettings}
    >
      <Icon name="settings" size={20} />
      <span class="side-label">Settings</span>
    </button>
  </div>

  <div class="side-playlists">
    <div class="side-section">
      <span>Playlists</span>
      {#if loadingPlaylists}<span class="spinner side-spinner"></span>{/if}
    </div>
    {#if playlists.length}
      {#each playlists as playlist (playlist.id)}
        <button
          class="side-playlist"
          class:on={ui.route.kind === 'playlist' && ui.route.id === playlist.id}
          title={playlist.name}
          onclick={() => openPlaylist(playlist.id)}
        >
          <Icon name="queue" size={15} />
          <span class="side-playlist-name">{playlist.name}</span>
          {#if playlist.songCount}
            <span class="side-playlist-count">{playlist.songCount}</span>
          {/if}
        </button>
      {/each}
    {:else if !loadingPlaylists}
      <p class="side-empty">No playlists yet.</p>
    {/if}
  </div>

</nav>
