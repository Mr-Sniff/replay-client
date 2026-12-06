<script lang="ts">
  import { auth } from '../../stores/auth.svelte';
  import { settings } from '../../stores/settings.svelte';
  import { downloads } from '../../stores/downloads.svelte';
  import { updates } from '../../stores/updates.svelte';
  import { ui } from '../../stores/ui.svelte';
  import { formatBytes, plural } from '../../format';
  import { isDesktop } from '../../desktop';
  import Icon from '../../components/Icon.svelte';

  const session = $derived(auth.session);

  const serverLabel = $derived(
    (session?.server ?? '—').replace(/^https?:\/\//, '').replace(/\/+$/, ''),
  );

  const replayGainLabel = $derived(
    settings.s.replayGain === 'album'
      ? 'Album'
      : settings.s.replayGain === 'track'
        ? 'Track'
        : 'Off',
  );

  const motionLabel = $derived(
    settings.s.backgroundMotion === 'always'
      ? 'always'
      : settings.s.backgroundMotion === 'off'
        ? 'off'
        : 'follow system',
  );

  const lyricsStyleLabel = $derived(
    settings.s.lyricsStyle === 'poster'
      ? 'Poster'
      : settings.s.lyricsStyle === 'bold'
        ? 'Bold'
        : 'Classic',
  );

  const replayConfigured = $derived(Boolean(settings.s.replayServer && settings.s.replayToken));

  const updateLabel = $derived(
    updates.available && updates.latest?.versionName
      ? `${updates.latest.versionName} available`
      : `v${updates.currentVersion || '—'}`,
  );
</script>

<section class="settings-card settings-menu">
  <button class="setting-row menu-row" onclick={() => ui.openSettings('account')}>
    <span class="menu-icon"><Icon name="user" size={18} /></span>
    <span class="menu-text">
      <span class="menu-title">Account</span>
      <span class="menu-summary">{serverLabel} · {session?.user ?? '—'}</span>
    </span>
    <Icon name="chevronRight" size={16} />
  </button>
  <button class="setting-row menu-row" onclick={() => ui.openSettings('playback')}>
    <span class="menu-icon"><Icon name="volume" size={18} /></span>
    <span class="menu-text">
      <span class="menu-title">Playback</span>
      <span class="menu-summary">ReplayGain {replayGainLabel} · dots {motionLabel}</span>
    </span>
    <Icon name="chevronRight" size={16} />
  </button>
  {#if isDesktop}
    <button class="setting-row menu-row" onclick={() => ui.openSettings('desktop')}>
      <span class="menu-icon"><Icon name="desktop" size={18} /></span>
      <span class="menu-text">
        <span class="menu-title">Desktop</span>
        <span class="menu-summary">
          {settings.s.desktopLayout === 'docked' ? 'Docked panel' : 'Player bar'} · close to tray
          {settings.s.closeToTray ? 'on' : 'off'}
        </span>
      </span>
      <Icon name="chevronRight" size={16} />
    </button>
  {/if}
  <button class="setting-row menu-row" onclick={() => ui.openSettings('lyrics')}>
    <span class="menu-icon"><Icon name="lyrics" size={18} /></span>
    <span class="menu-text">
      <span class="menu-title">Lyrics</span>
      <span class="menu-summary">
        {lyricsStyleLabel} · {settings.s.lyricsAccent ? 'accent colour' : 'plain colours'}
      </span>
    </span>
    <Icon name="chevronRight" size={16} />
  </button>
  <button class="setting-row menu-row" onclick={() => ui.openSettings('downloads')}>
    <span class="menu-icon"><Icon name="download" size={18} /></span>
    <span class="menu-text">
      <span class="menu-title">Downloads</span>
      <span class="menu-summary">
        {formatBytes(downloads.usedBytes)} · {downloads.done.length}
        {plural(downloads.done.length, 'song')}
      </span>
    </span>
    <Icon name="chevronRight" size={16} />
  </button>
</section>

<section class="settings-card settings-menu">
  <button class="setting-row menu-row" onclick={() => ui.openSettings('tracking')}>
    <span class="menu-icon"><Icon name="activity" size={18} /></span>
    <span class="menu-text">
      <span class="menu-title">Replay &amp; tracking</span>
      <span class="menu-summary">
        Replay {replayConfigured ? 'configured' : 'not set up'} · scrobbling
        {settings.s.scrobble ? 'on' : 'off'}
      </span>
    </span>
    <Icon name="chevronRight" size={16} />
  </button>
  <button class="setting-row menu-row" onclick={() => ui.openSettings('updates')}>
    <span class="menu-icon"><Icon name="cloud" size={18} /></span>
    <span class="menu-text">
      <span class="menu-title">App updates</span>
      <span class="menu-summary">{updateLabel}</span>
    </span>
    <Icon name="chevronRight" size={16} />
  </button>
</section>

<section class="settings-card settings-menu">
  <button class="setting-row menu-row" aria-label="Open diagnostics" onclick={() => ui.openDiagnostics()}>
    <span class="menu-icon"><Icon name="log" size={18} /></span>
    <span class="menu-text">
      <span class="menu-title">Diagnostics</span>
      <span class="menu-summary">Native player events and browser errors</span>
    </span>
    <Icon name="chevronRight" size={16} />
  </button>
</section>

<section class="settings-card about-card">
  <h2 class="h2">About</h2>
  <p class="setting-note">
    Replay Player · v0.4 preview · the 3f interface. Playback, tracking and downloads are handled
    natively; this screen only reads and asks.
  </p>
</section>

<style>
  .settings-menu {
    padding: 6px 16px;
  }
  .menu-row {
    width: 100%;
    gap: 14px;
    text-align: left;
    border-radius: 10px;
    padding: 10px 4px;
    margin: 0 -4px;
  }
  .menu-row:active {
    background: var(--panel-2);
  }
  .menu-icon {
    display: flex;
    align-items: center;
    justify-content: center;
    width: 34px;
    height: 34px;
    flex: none;
    border-radius: 10px;
    background: var(--panel-2);
    color: var(--tint-ink);
  }
  .menu-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    flex: 1;
    min-width: 0;
  }
  .menu-title {
    font-size: var(--fs-13);
    font-weight: 650;
    color: var(--text);
  }
  .menu-summary {
    font-size: var(--fs-11);
    color: var(--text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }
  .menu-row > :global(.ic) {
    color: var(--text-2);
    flex: none;
  }
</style>
