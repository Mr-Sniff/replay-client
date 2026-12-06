<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { ReplayPlayer } from '../native/player';
  import type { SyncStatus, WordSyncRequest } from '../native/player';
  import type { TranscodeFormat } from '../api/subsonic';
  import { TRANSCODE_OPTIONS } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { settings, LIMIT_PRESETS } from '../stores/settings.svelte';
  import { downloads } from '../stores/downloads.svelte';
  import { updates } from '../stores/updates.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import { formatBytes, plural } from '../format';
  import { desktopApi, isDesktop } from '../desktop';
  import type { DesktopPlatformInfo } from '../desktop';
  import Icon from '../components/Icon.svelte';

  let pending = $state(0);
  let deviceName = $state(settings.s.deviceName);
  let replayServer = $state(settings.s.replayServer);
  let replayToken = $state(settings.s.replayToken);
  let sync = $state<SyncStatus | null>(null);
  let syncing = $state(false);
  let wordSyncRequests = $state<WordSyncRequest[]>([]);
  let wordSyncTimer: ReturnType<typeof setInterval> | null = null;
  let desktopInfo = $state<DesktopPlatformInfo | null>(null);
  let removeSyncListener: (() => void) | undefined;

  const session = $derived(auth.session);
  const replayReady = $derived(Boolean(settings.s.replayServer && settings.s.replayToken));
  const dataPath = $derived(
    !desktopInfo
      ? 'the app data folder'
      : desktopInfo.platform === 'win32'
        ? '%APPDATA%\\Replay Player\\'
        : desktopInfo.platform === 'darwin'
          ? '~/Library/Application Support/Replay Player/'
          : '~/.config/Replay Player/',
  );

  onMount(() => {
    void loadPending();
    void downloads.refresh();
    void loadSync();
    startWordSync();
    if (isDesktop && desktopApi) {
      void desktopApi
        .platformInfo()
        .then((info) => (desktopInfo = info))
        .catch(() => undefined);
    }
    ReplayPlayer.addListener('sync', (status) => {
      sync = status;
    })
      .then((handle) => {
        removeSyncListener = () => void handle.remove();
      })
      .catch(() => undefined);
  });

  onDestroy(() => {
    removeSyncListener?.();
    stopWordSync();
  });

  function startWordSync(): void {
    if (wordSyncTimer) return;
    void loadWordSyncRequests();
    wordSyncTimer = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void loadWordSyncRequests();
    }, 5000);
  }

  function stopWordSync(): void {
    if (!wordSyncTimer) return;
    clearInterval(wordSyncTimer);
    wordSyncTimer = null;
  }

  async function loadWordSyncRequests(): Promise<void> {
    if (!settings.s.replayServer || !settings.s.replayToken) {
      wordSyncRequests = [];
      return;
    }
    try {
      wordSyncRequests = (await ReplayPlayer.getWordSyncRequests()).requests;
    } catch {
      // keep the last list; the next tick tries again
    }
  }

  async function retryWordSync(request: WordSyncRequest): Promise<void> {
    try {
      await ReplayPlayer.requestWordSync({
        songId: request.songId,
        title: request.title,
        artist: request.artist,
        album: request.album,
      });
      toast.show('Word sync requested');
      await loadWordSyncRequests();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  function wordSyncStatus(request: WordSyncRequest): string {
    if (request.done || request.status === 'done') return 'Done';
    if (request.status === 'processing') return request.stage ? `Working: ${request.stage}` : 'Working';
    if (request.status === 'failed') return `Failed: ${request.error || 'unknown error'}`;
    return 'Queued';
  }

  function relativeTime(value?: string | null): string {
    const at = value ? Date.parse(value) : NaN;
    if (!Number.isFinite(at)) return '';
    const minutes = Math.round((Date.now() - at) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    return `${Math.round(hours / 24)} d ago`;
  }

  async function loadSync(): Promise<void> {
    try {
      sync = await ReplayPlayer.getSyncStatus();
    } catch {
      sync = null;
    }
  }

  async function saveReplayServer(): Promise<void> {
    const server = replayServer.trim().replace(/\/+$/, '');
    replayServer = server;
    if (server === settings.s.replayServer) return;
    await settings.patch({ replayServer: server });
  }

  async function saveReplayToken(): Promise<void> {
    // The token is only stored in Preferences / native prefs; it is never logged.
    const token = replayToken.trim();
    replayToken = token;
    if (token === settings.s.replayToken) return;
    await settings.patch({ replayToken: token });
  }

  async function syncNow(): Promise<void> {
    if (syncing) return;
    syncing = true;
    try {
      sync = await ReplayPlayer.syncNow();
    } catch {
      await loadSync();
    } finally {
      syncing = false;
    }
  }

  function syncTime(value: string | null): string {
    if (!value) return 'Never';
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
  }

  async function loadPending(): Promise<void> {
    try {
      const res = await ReplayPlayer.getScrobbleQueue();
      pending = res.pending;
    } catch {
      pending = 0;
    }
  }

  async function saveDevice(): Promise<void> {
    const name = deviceName.trim();
    if (!name || name === settings.s.deviceName) {
      deviceName = settings.s.deviceName;
      return;
    }
    await settings.patch({ deviceName: name });
    toast.show('Device name saved');
  }

  function setReplayGain(value: string): void {
    void settings.patch({ replayGain: value as 'off' | 'track' | 'album' });
  }

  function setPreamp(value: string): void {
    const n = Number(value);
    void settings.patch({ preampDb: Number.isFinite(n) ? Math.max(-12, Math.min(12, n)) : 0 });
  }

  function setFormat(key: 'wifiFormat' | 'mobileFormat', value: string): void {
    const format = value as TranscodeFormat;
    if (key === 'wifiFormat') void settings.patch({ wifiFormat: format });
    else void settings.patch({ mobileFormat: format });
  }

  function setPercent(value: string): void {
    const n = Number(value);
    void settings.patch({ scrobblePercent: Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : 50 });
  }

  function setMaxSeconds(value: string): void {
    const n = Number(value);
    void settings.patch({ scrobbleMaxSeconds: Number.isFinite(n) ? Math.max(30, n) : 240 });
  }

  function setLimit(value: string): void {
    void settings.patch({ limitBytes: Number(value) || 0 });
  }

  function setBackgroundMotion(value: string): void {
    void settings.patch({ backgroundMotion: value as 'system' | 'always' | 'off' });
  }

  function setDotsFollow(value: string): void {
    void settings.patch({ dotsFollow: value as 'voice' | 'whole' });
  }

  async function deleteAll(): Promise<void> {
    if (!confirm('Delete every downloaded track? They can be downloaded again later.')) return;
    try {
      await ReplayPlayer.deleteAllDownloads();
      await downloads.refresh();
      toast.show('All downloads deleted');
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function toggleCloseToTray(): Promise<void> {
    const next = !settings.s.closeToTray;
    await settings.patch({ closeToTray: next });
    try {
      await desktopApi?.setCloseToTray(next);
    } catch {
      // the switch still drives this session
    }
  }

  function setCastRelayPort(value: string): void {
    const n = Number(value);
    const port = Number.isFinite(n) ? Math.max(0, Math.min(65535, Math.round(n))) : 0;
    void settings.patch({ castRelayPort: port });
  }

  async function logout(): Promise<void> {
    if (!confirm('Log out? The listening log stays on this device.')) return;
    try {
      await ReplayPlayer.clearQueue();
    } catch {
      // player may not be ready
    }
    try {
      await ReplayPlayer.deleteSession();
    } catch {
      // best effort; Replay may not be configured
    }
    try {
      await auth.logout();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }
</script>

<main class="screen active">
  <div class="screen-nav">
    <button class="iconbtn" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={22} />
    </button>
    <span class="nav-title">Settings</span>
    <span class="nav-spacer"></span>
  </div>

  <header class="shead">
    <span class="eyebrow">On this device</span>
    <h1 class="h1">Tune it.</h1>
    <p class="sub">Playback, scrobbling and storage. The password never leaves the login screen.</p>
  </header>

  <section class="settings-card">
    <h2 class="h2">Account</h2>
    <div class="setting-row">
      <span class="setting-name">Server</span>
      <span class="setting-value mono">{session?.server ?? '—'}</span>
    </div>
    <div class="setting-row">
      <span class="setting-name">User</span>
      <span class="setting-value">{session?.user ?? '—'}</span>
    </div>
    <div class="setting-row">
      <label class="setting-name" for="device-name">Device name</label>
      <input
        id="device-name"
        class="input slim"
        bind:value={deviceName}
        onblur={saveDevice}
        onkeydown={(e) => {
          if (e.key === 'Enter') void saveDevice();
        }}
      />
    </div>
    <p class="setting-note">
      The device name goes into every play record, so Replay knows where the listening happened.
    </p>
    <button class="text-btn danger" onclick={logout}>Log out</button>
  </section>

  {#if isDesktop}
    <section class="settings-card">
      <h2 class="h2">Desktop</h2>
      <div class="setting-row">
        <label class="setting-name" for="desktop-layout">Layout</label>
        <select
          id="desktop-layout"
          class="select"
          value={settings.s.desktopLayout}
          onchange={(e) =>
            void settings.patch({
              desktopLayout: e.currentTarget.value as 'bar' | 'docked',
            })}
        >
          <option value="bar">Player bar</option>
          <option value="docked">Docked panel</option>
        </select>
      </div>
      <p class="setting-note">
        The player bar sits under the library. The docked panel puts Now playing's details and
        controls in a column on the right, with the library running to the bottom.
      </p>
      <div class="setting-row">
        <span class="setting-name">Close to tray</span>
        <button
          class="switch"
          class:on={settings.s.closeToTray}
          role="switch"
          aria-checked={settings.s.closeToTray}
          aria-label="Close to tray"
          onclick={toggleCloseToTray}
        >
          <span></span>
        </button>
      </div>
      <p class="setting-note">
        Closing the window keeps playback running in the tray. Turn this off to quit with the
        window.
      </p>
      <div class="setting-row">
        <label class="setting-name" for="cast-relay-port">Cast relay port</label>
        <input
          id="cast-relay-port"
          class="input slim tiny"
          type="number"
          min="0"
          max="65535"
          step="1"
          value={settings.s.castRelayPort || ''}
          placeholder="45000"
          onchange={(e) => setCastRelayPort(e.currentTarget.value)}
        />
      </div>
      <p class="setting-note">
        Leave empty or 0 to use port 45000, the default your firewall can allow once. If that port
        is taken, a random free port is used instead. Set a fixed port when your firewall only
        allows one; Windows asks to allow the app on private networks the first time.
      </p>
      {#if desktopInfo}
        <div class="setting-row">
          <span class="setting-name">This machine</span>
          <span class="setting-value">
            {desktopInfo.kind === 'laptop' ? 'Laptop' : 'Desktop'} · {desktopInfo.model || 'PC'}
            {#if desktopInfo.osRelease}· {desktopInfo.osRelease}{/if}
          </span>
        </div>
      {/if}
      <div class="setting-row">
        <span class="setting-name">Data location</span>
        <span class="setting-value mono">{dataPath}</span>
      </div>
      <p class="setting-note">
        Play records, settings, downloads (<code>library/</code>) and the encrypted Replay token
        live there. The Replay token is never written to localStorage.
      </p>
    </section>
  {/if}

  <section class="settings-card">
    <h2 class="h2">Playback</h2>
    <div class="setting-row">
      <label class="setting-name" for="rg">ReplayGain</label>
      <select id="rg" class="select" value={settings.s.replayGain} onchange={(e) => setReplayGain(e.currentTarget.value)}>
        <option value="off">Off</option>
        <option value="track">Track</option>
        <option value="album">Album</option>
      </select>
    </div>
    <div class="setting-row">
      <label class="setting-name" for="preamp">Pre-amp (dB)</label>
      <input id="preamp" class="input slim" type="number" min="-12" max="12" step="1" value={settings.s.preampDb} onchange={(e) => setPreamp(e.currentTarget.value)} />
    </div>
    <div class="setting-row">
      <label class="setting-name" for="wifi-format">On Wi-Fi</label>
      <select id="wifi-format" class="select" value={settings.s.wifiFormat} onchange={(e) => setFormat('wifiFormat', e.currentTarget.value)}>
        {#each TRANSCODE_OPTIONS as option (option.value)}
          <option value={option.value}>{option.label}</option>
        {/each}
      </select>
    </div>
    <div class="setting-row">
      <label class="setting-name" for="mobile-format">On mobile data</label>
      <select id="mobile-format" class="select" value={settings.s.mobileFormat} onchange={(e) => setFormat('mobileFormat', e.currentTarget.value)}>
        {#each TRANSCODE_OPTIONS as option (option.value)}
          <option value={option.value}>{option.label}</option>
        {/each}
      </select>
    </div>
    <p class="setting-note">
      “Original” streams the file untouched. Opus and MP3 are converted by Navidrome on the fly.
    </p>
  </section>

  <section class="settings-card">
    <h2 class="h2">Lyrics</h2>
    <div class="setting-row">
      <label class="setting-name" for="lyrics-style">Full-screen style</label>
      <select
        id="lyrics-style"
        class="select"
        value={settings.s.lyricsStyle}
        onchange={(e) =>
          void settings.patch({
            lyricsStyle: e.currentTarget.value as 'classic' | 'poster',
          })}
      >
        <option value="classic">Classic</option>
        <option value="poster">Poster</option>
      </select>
    </div>
    <p class="setting-note">
      Classic shows the current line word by word. Poster shows one whole line at a time, larger,
      with the background and text colours flipping on each line. Poster only works on word-synced
      songs; plain (unsynced) and line-synced lyrics use Classic. Request word sync for a song
      from its long-press menu.
    </p>
  </section>

  <section class="settings-card">
    <h2 class="h2">Background</h2>
    <div class="setting-row">
      <label class="setting-name" for="bg-motion">Animation</label>
      <select
        id="bg-motion"
        class="select"
        value={settings.s.backgroundMotion}
        onchange={(e) => setBackgroundMotion(e.currentTarget.value)}
      >
        <option value="system">Follow system</option>
        <option value="always">Always</option>
        <option value="off">Off</option>
      </select>
    </div>
    <div class="setting-row">
      <label class="setting-name" for="dots-follow">Dots follow</label>
      <select
        id="dots-follow"
        class="select"
        value={settings.s.dotsFollow}
        onchange={(e) => setDotsFollow(e.currentTarget.value)}
      >
        <option value="voice">Voice</option>
        <option value="whole">Whole song</option>
      </select>
    </div>
    <p class="setting-note">
      The halftone dots behind Home and Now playing. “Follow system” honours the reduced-motion
      preference; “Always” animates even on desktops that ask for less motion. Desktop starts on
      Always, phones on Follow system. On Now playing, “Dots follow” sets what makes them swell:
      the singing voice (instruments behind it matter less) or the whole song's loudness.
    </p>
  </section>

  <section class="settings-card">
    <h2 class="h2">Scrobbling</h2>
    <div class="setting-row">
      <span class="setting-name">Send Navidrome scrobbles</span>
      <button class="switch" class:on={settings.s.scrobble} role="switch" aria-checked={settings.s.scrobble} aria-label="Send Navidrome scrobbles" onclick={() => settings.patch({ scrobble: !settings.s.scrobble })}>
        <span></span>
      </button>
    </div>
    <div class="setting-row">
      <label class="setting-name" for="scrobble-percent">At</label>
      <span class="setting-inline">
        <input id="scrobble-percent" class="input slim tiny" type="number" min="1" max="100" step="5" value={settings.s.scrobblePercent} onchange={(e) => setPercent(e.currentTarget.value)} />
        <span class="unit">% of the song</span>
      </span>
    </div>
    <div class="setting-row">
      <label class="setting-name" for="scrobble-max">Or after</label>
      <span class="setting-inline">
        <input id="scrobble-max" class="input slim tiny" type="number" min="30" step="10" value={settings.s.scrobbleMaxSeconds} onchange={(e) => setMaxSeconds(e.currentTarget.value)} />
        <span class="unit">seconds</span>
      </span>
    </div>
    <p class="setting-note">
      Whichever comes first, at least 30 seconds. Keeps Koito and Last.fm in step with Replay.
    </p>
  </section>

  <section class="settings-card">
    <h2 class="h2">Downloads</h2>
    <button class="setting-row setting-link" aria-label="Manage downloads" onclick={() => ui.openDownloads()}>
      <span class="setting-name">Download manager</span>
      <span class="setting-value">
        {formatBytes(downloads.usedBytes)} · {downloads.done.length}
        {plural(downloads.done.length, 'song')}
        <Icon name="chevronRight" size={14} />
      </span>
    </button>
    <div class="setting-row">
      <span class="setting-name">Wi-Fi only</span>
      <button class="switch" class:on={settings.s.wifiOnly} role="switch" aria-checked={settings.s.wifiOnly} aria-label="Download on Wi-Fi only" onclick={() => settings.patch({ wifiOnly: !settings.s.wifiOnly })}>
        <span></span>
      </button>
    </div>
    <div class="setting-row">
      <label class="setting-name" for="storage-limit">Storage limit</label>
      <select id="storage-limit" class="select" value={String(settings.s.limitBytes)} onchange={(e) => setLimit(e.currentTarget.value)}>
        {#each LIMIT_PRESETS as preset (preset.value)}
          <option value={String(preset.value)}>{preset.label}</option>
        {/each}
      </select>
    </div>
    <div class="setting-row">
      <span class="setting-name">Used</span>
      <span class="setting-value">{formatBytes(downloads.usedBytes)} of {formatBytes(downloads.usedBytes + downloads.freeBytes)}</span>
    </div>
    <div class="storage-bar" aria-hidden="true">
      <span style={`width:${Math.min(100, (downloads.usedBytes / Math.max(1, downloads.usedBytes + downloads.freeBytes)) * 100).toFixed(1)}%`}></span>
    </div>
    <p class="setting-note">
      {downloads.done.length} downloaded {plural(downloads.done.length, 'track')} · {formatBytes(downloads.freeBytes)} free on the device.
    </p>
    <button class="text-btn danger" onclick={deleteAll}>Delete all downloads</button>
  </section>

  <section class="settings-card">
    <h2 class="h2">Listening log</h2>
    <p class="setting-note">
      Every play on this device, with exact listening time, reasons, seeks and whether it was
      offline. Pending scrobbles are retried when the server is reachable.
    </p>
    <div class="setting-row">
      <span class="setting-name">Pending scrobbles</span>
      <span class="setting-value">
        {pending} {plural(pending, 'scrobble')}
        <button class="text-btn accent" onclick={loadPending}>Check</button>
      </span>
    </div>
  </section>

  <section class="settings-card">
    <h2 class="h2">Replay</h2>
    <p class="setting-note">
      Upload each play to your Replay server so it can show real listening minutes, skips, outputs
      and context. The device token is stored on this device and never shown in diagnostics.
    </p>
    <div class="setting-row">
      <label class="setting-name" for="replay-server">Server</label>
      <input
        id="replay-server"
        class="input slim"
        type="url"
        autocomplete="off"
        placeholder="http://host:30045"
        bind:value={replayServer}
        onblur={saveReplayServer}
        onkeydown={(e) => {
          if (e.key === 'Enter') void saveReplayServer();
        }}
      />
    </div>
    <div class="setting-row">
      <label class="setting-name" for="replay-token">Device token</label>
      <input
        id="replay-token"
        class="input slim"
        type="password"
        autocomplete="off"
        spellcheck="false"
        bind:value={replayToken}
        onblur={saveReplayToken}
        onkeydown={(e) => {
          if (e.key === 'Enter') void saveReplayToken();
        }}
      />
    </div>
    <p class="setting-note">Uses the device name from Account. Device model is the phone model.</p>
    <div class="setting-row">
      <span class="setting-name">Send headphone/Bluetooth names</span>
      <button
        class="switch"
        class:on={settings.s.replaySendOutputNames}
        role="switch"
        aria-checked={settings.s.replaySendOutputNames}
        aria-label="Send headphone and Bluetooth names"
        onclick={() =>
          settings.patch({ replaySendOutputNames: !settings.s.replaySendOutputNames })}
      >
        <span></span>
      </button>
    </div>
    <div class="setting-row">
      <span class="setting-name">Send device model</span>
      <button
        class="switch"
        class:on={settings.s.replaySendModel}
        role="switch"
        aria-checked={settings.s.replaySendModel}
        aria-label="Send device model"
        onclick={() => settings.patch({ replaySendModel: !settings.s.replaySendModel })}
      >
        <span></span>
      </button>
    </div>
    <div class="setting-row">
      <span class="setting-name">Allow remote control</span>
      <button
        class="switch"
        class:on={settings.s.replayAllowRemoteControl}
        role="switch"
        aria-checked={settings.s.replayAllowRemoteControl}
        aria-label="Allow remote control"
        onclick={() =>
          settings.patch({ replayAllowRemoteControl: !settings.s.replayAllowRemoteControl })}
      >
        <span></span>
      </button>
    </div>
    <div class="setting-row">
      <span class="setting-name">Last sync</span>
      <span class="setting-value replay-last">{syncTime(sync?.lastSyncAt ?? null)}</span>
    </div>
    <div class="setting-row">
      <span class="setting-name">Waiting records</span>
      <span class="setting-value replay-waiting">{sync?.waiting ?? 0}</span>
    </div>
    <div class="setting-row">
      <span class="setting-name">Rejected</span>
      <span class="setting-value replay-rejected">{sync?.rejected ?? 0}</span>
    </div>
    {#if sync?.lastError}
      <div class="error-box replay-error">{sync.lastError}</div>
    {/if}
    <button class="text-btn accent replay-sync" onclick={syncNow} disabled={syncing}>
      {syncing ? 'Syncing…' : 'Sync now'}
    </button>
  </section>

  {#if replayReady}
    <section class="settings-card word-sync-card">
      <h2 class="h2">Word sync</h2>
      <p class="setting-note">
        Ask Replay to align this song's lyrics word by word. Requests are processed on the host,
        one song at a time; finished lyrics unlock the Poster style.
      </p>
      {#if wordSyncRequests.length === 0}
        <p class="setting-note word-sync-empty">
          No word-sync requests yet. Long-press a song and choose Request word sync.
        </p>
      {:else}
        {#each wordSyncRequests as request (request.songId)}
          <div class="setting-row word-sync-row">
            <span class="setting-name word-sync-song">
              {request.title || request.songId}
              {request.artist ? ` · ${request.artist}` : ''}
            </span>
            <span
              class="word-sync-status"
              class:is-done={request.done || request.status === 'done'}
              class:is-failed={request.status === 'failed'}
              class:is-working={request.status === 'processing'}
            >
              {wordSyncStatus(request)}
            </span>
            <span class="word-sync-time">{relativeTime(request.requestedAt)}</span>
            {#if request.status === 'failed' && !request.done}
              <button class="text-btn accent word-sync-retry" onclick={() => retryWordSync(request)}>
                Retry
              </button>
            {/if}
          </div>
        {/each}
      {/if}
    </section>
  {/if}

  <section class="settings-card">
    <h2 class="h2">App updates</h2>
    <div class="setting-row">
      <span class="setting-name">Current version</span>
      <span class="setting-value app-update-version">{updates.currentVersion || '—'}</span>
    </div>
    {#if isDesktop}
      <div class="setting-row">
        <span class="setting-name">Update</span>
        <span class="setting-value">Update with <code>replay-player update</code></span>
      </div>
      <p class="setting-note">
        The desktop app updates through its own script. The phone app updates itself from your
        Replay server.
      </p>
    {:else}
      <div class="setting-row">
        <span class="setting-name">Latest</span>
        <span class="setting-value app-update-status">
          {#if updates.checking}
            Checking…
          {:else if updates.error}
            {updates.error}
          {:else if updates.available && updates.latest}
            {updates.latest?.versionName ?? ''}{updates.latest?.size
              ? ` · ${formatBytes(updates.latest?.size ?? 0)}`
              : ''}
          {:else if updates.checked && updates.reason === 'no-server'}
            Set the Replay server above first
          {:else if updates.checked && updates.reason === 'unpublished'}
            No build published on the server
          {:else if updates.checked && updates.reason === 'web'}
            Updates need the Android app
          {:else if updates.checked}
            You're up to date
          {:else}
            Not checked yet
          {/if}
        </span>
      </div>
      {#if updates.available && updates.latest?.notes}
        <p class="setting-note app-update-notes">{updates.latest?.notes}</p>
      {/if}
      {#if updates.state === 'downloading' || updates.state === 'verifying'}
        <div class="storage-bar app-update-progress" aria-hidden="true">
          <span style={`width:${(updates.progress * 100).toFixed(1)}%`}></span>
        </div>
        <p class="setting-note">
          {updates.state === 'verifying' ? 'Verifying…' : `${Math.round(updates.progress * 100)}%`}
        </p>
      {/if}
      {#if updates.state === 'needsPermission'}
        <p class="setting-note app-update-permission">
          Android needs permission to install apps from Replay. Turn on “Allow from this source”,
          then come back: the install continues automatically.
        </p>
        <button class="text-btn accent" onclick={() => updates.install()}>
          Open permission settings
        </button>
      {:else if updates.available}
        <button
          class="text-btn accent app-update-install"
          onclick={() =>
            updates.state === 'ready' ? updates.install() : updates.downloadAndInstall()}
          disabled={updates.state === 'downloading' ||
            updates.state === 'verifying' ||
            updates.state === 'installing'}
        >
          {updates.state === 'installing'
            ? 'Opening installer…'
            : updates.state === 'ready'
              ? 'Install update'
              : 'Download and install'}
        </button>
      {/if}
      <button
        class="text-btn accent app-update-check"
        onclick={() => updates.check(true)}
        disabled={updates.checking ||
          updates.state === 'downloading' ||
          updates.state === 'verifying'}
      >
        {updates.checking ? 'Checking…' : 'Check for updates'}
      </button>
    {/if}
  </section>

  <section class="settings-card">
    <h2 class="h2">Diagnostics</h2>
    <p class="setting-note">
      The last 300 native player events and browser errors, with URLs stripped of their tokens.
      Open this when a button does nothing on the phone.
    </p>
    <button class="text-btn accent" onclick={() => ui.openDiagnostics()}>Open diagnostics</button>
  </section>

  <section class="settings-card about-card">
    <h2 class="h2">About</h2>
    <p class="setting-note">
      Replay Player · v0.4 preview · the 3f interface. Playback, tracking and downloads are handled
      natively; this screen only reads and asks.
    </p>
  </section>
</main>

<style>
  .word-sync-row {
    flex-wrap: wrap;
    gap: 4px 10px;
  }
  .word-sync-song {
    flex: 1 1 100%;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .word-sync-status {
    padding: 2px 9px;
    border-radius: 999px;
    background: var(--panel-2);
    color: var(--text-2);
    font-size: var(--fs-11);
    font-weight: 600;
    letter-spacing: .01em;
  }
  .word-sync-status.is-working { color: var(--tint-ink); }
  .word-sync-status.is-done {
    background: color-mix(in srgb, var(--tint-1) 16%, transparent);
    color: var(--tint-ink);
  }
  .word-sync-status.is-failed { color: #ff8f86; }
  .word-sync-time {
    color: var(--text-2);
    font-size: var(--fs-11);
    font-variant-numeric: tabular-nums;
  }
  .word-sync-retry {
    padding: 0;
    margin-left: auto;
  }
</style>
