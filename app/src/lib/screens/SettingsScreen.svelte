<script lang="ts">
  import { ui } from '../stores/ui.svelte';
  import type { SettingsSection } from '../stores/ui.svelte';
  import Icon from '../components/Icon.svelte';
  import SettingsMenu from './settings/SettingsMenu.svelte';
  import AccountSettings from './settings/AccountSettings.svelte';
  import PlaybackSettings from './settings/PlaybackSettings.svelte';
  import DesktopSettings from './settings/DesktopSettings.svelte';
  import LyricsSettings from './settings/LyricsSettings.svelte';
  import DownloadsSettings from './settings/DownloadsSettings.svelte';
  import TrackingSettings from './settings/TrackingSettings.svelte';
  import UpdatesSettings from './settings/UpdatesSettings.svelte';

  const TITLES: Record<SettingsSection, string> = {
    account: 'Account',
    playback: 'Playback',
    desktop: 'Desktop',
    lyrics: 'Lyrics',
    downloads: 'Downloads',
    tracking: 'Replay & tracking',
    updates: 'App updates',
  };

  const section = $derived(ui.route.kind === 'settings' ? ui.route.section : undefined);
</script>

<main class="screen active">
  <div class="screen-nav">
    <button class="iconbtn" aria-label="Back" onclick={() => ui.backFromSettings()}>
      <Icon name="chevronLeft" size={22} />
    </button>
    <span class="nav-title">{section ? TITLES[section] : 'Settings'}</span>
    <span class="nav-spacer"></span>
  </div>

  {#if !section}
    <header class="shead">
      <span class="eyebrow">On this device</span>
      <h1 class="h1">Tune it.</h1>
      <p class="sub">Playback, scrobbling and storage. The password never leaves the login screen.</p>
    </header>

    <SettingsMenu />
  {:else if section === 'account'}
    <AccountSettings />
  {:else if section === 'playback'}
    <PlaybackSettings />
  {:else if section === 'desktop'}
    <DesktopSettings />
  {:else if section === 'lyrics'}
    <LyricsSettings />
  {:else if section === 'downloads'}
    <DownloadsSettings />
  {:else if section === 'tracking'}
    <TrackingSettings />
  {:else if section === 'updates'}
    <UpdatesSettings />
  {/if}
</main>
