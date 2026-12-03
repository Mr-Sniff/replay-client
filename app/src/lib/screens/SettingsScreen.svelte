<script lang="ts">
  import { onMount } from 'svelte';
  import { ReplayPlayer } from '../native/player';
  import type { TranscodeFormat } from '../api/subsonic';
  import { TRANSCODE_OPTIONS } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { settings, LIMIT_PRESETS } from '../stores/settings.svelte';
  import { downloads } from '../stores/downloads.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import { formatBytes, plural } from '../format';
  import Icon from '../components/Icon.svelte';

  let pending = $state(0);
  let deviceName = $state(settings.s.deviceName);

  const session = $derived(auth.session);

  onMount(() => {
    void loadPending();
    void downloads.refresh();
  });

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

  async function logout(): Promise<void> {
    if (!confirm('Log out? The listening log stays on this device.')) return;
    try {
      await ReplayPlayer.clearQueue();
    } catch {
      // player may not be ready
    }
    try {
      await auth.logout();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }
</script>

<main class="screen">
  <header class="hero compact">
    <p class="kicker">Settings</p>
    <h1 class="hero-title">Tune it.</h1>
    <p class="hero-line">
      Playback, scrobbling and storage. Everything is stored on the device; the password never is.
    </p>
  </header>

  <div class="page-body">
    <section class="settings-card">
      <h2>Account</h2>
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

    <section class="settings-card">
      <h2>Playback</h2>
      <div class="setting-row">
        <label class="setting-name" for="rg">ReplayGain</label>
        <select
          id="rg"
          class="select"
          value={settings.s.replayGain}
          onchange={(e) => setReplayGain(e.currentTarget.value)}
        >
          <option value="off">Off</option>
          <option value="track">Track</option>
          <option value="album">Album</option>
        </select>
      </div>
      <div class="setting-row">
        <label class="setting-name" for="preamp">Pre-amp (dB)</label>
        <input
          id="preamp"
          class="input slim"
          type="number"
          min="-12"
          max="12"
          step="1"
          value={settings.s.preampDb}
          onchange={(e) => setPreamp(e.currentTarget.value)}
        />
      </div>
      <div class="setting-row">
        <label class="setting-name" for="wifi-format">On Wi-Fi</label>
        <select
          id="wifi-format"
          class="select"
          value={settings.s.wifiFormat}
          onchange={(e) => setFormat('wifiFormat', e.currentTarget.value)}
        >
          {#each TRANSCODE_OPTIONS as option (option.value)}
            <option value={option.value}>{option.label}</option>
          {/each}
        </select>
      </div>
      <div class="setting-row">
        <label class="setting-name" for="mobile-format">On mobile data</label>
        <select
          id="mobile-format"
          class="select"
          value={settings.s.mobileFormat}
          onchange={(e) => setFormat('mobileFormat', e.currentTarget.value)}
        >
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
      <h2>Scrobbling</h2>
      <div class="setting-row">
        <span class="setting-name">Send Navidrome scrobbles</span>
        <button
          class="switch"
          class:on={settings.s.scrobble}
          role="switch"
          aria-checked={settings.s.scrobble}
          aria-label="Send Navidrome scrobbles"
          onclick={() => settings.patch({ scrobble: !settings.s.scrobble })}
        >
          <span></span>
        </button>
      </div>
      <div class="setting-row">
        <label class="setting-name" for="scrobble-percent">At</label>
        <span class="setting-inline">
          <input
            id="scrobble-percent"
            class="input slim tiny"
            type="number"
            min="1"
            max="100"
            step="5"
            value={settings.s.scrobblePercent}
            onchange={(e) => setPercent(e.currentTarget.value)}
          />
          <span class="unit">% of the song</span>
        </span>
      </div>
      <div class="setting-row">
        <label class="setting-name" for="scrobble-max">Or after</label>
        <span class="setting-inline">
          <input
            id="scrobble-max"
            class="input slim tiny"
            type="number"
            min="30"
            step="10"
            value={settings.s.scrobbleMaxSeconds}
            onchange={(e) => setMaxSeconds(e.currentTarget.value)}
          />
          <span class="unit">seconds</span>
        </span>
      </div>
      <p class="setting-note">
        Whichever comes first, at least 30 seconds. Keeps Koito and Last.fm in step with Replay.
      </p>
    </section>

    <section class="settings-card">
      <h2>Downloads</h2>
      <div class="setting-row">
        <span class="setting-name">Wi-Fi only</span>
        <button
          class="switch"
          class:on={settings.s.wifiOnly}
          role="switch"
          aria-checked={settings.s.wifiOnly}
          aria-label="Download on Wi-Fi only"
          onclick={() => settings.patch({ wifiOnly: !settings.s.wifiOnly })}
        >
          <span></span>
        </button>
      </div>
      <div class="setting-row">
        <label class="setting-name" for="storage-limit">Storage limit</label>
        <select
          id="storage-limit"
          class="select"
          value={String(settings.s.limitBytes)}
          onchange={(e) => setLimit(e.currentTarget.value)}
        >
          {#each LIMIT_PRESETS as preset (preset.value)}
            <option value={String(preset.value)}>{preset.label}</option>
          {/each}
        </select>
      </div>
      <div class="setting-row">
        <span class="setting-name">Used</span>
        <span class="setting-value">
          {formatBytes(downloads.usedBytes)} of {formatBytes(
            downloads.usedBytes + downloads.freeBytes,
          )}
        </span>
      </div>
      <div class="storage-bar" aria-hidden="true">
        <span
          style={`width:${Math.min(
            100,
            (downloads.usedBytes / Math.max(1, downloads.usedBytes + downloads.freeBytes)) * 100,
          ).toFixed(1)}%`}
        ></span>
      </div>
      <p class="setting-note">
        {downloads.done.length} downloaded {plural(downloads.done.length, 'track')} ·{' '}
        {formatBytes(downloads.freeBytes)} free on the device.
      </p>
      <button class="text-btn danger" onclick={deleteAll}>Delete all downloads</button>
    </section>

    <section class="settings-card">
      <h2>Listening log</h2>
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
      <button class="btn ghost wide" onclick={() => ui.openLog()}>
        <Icon name="log" size={15} /> Open the listening log
      </button>
    </section>

    <section class="settings-card about-card">
      <h2>About</h2>
      <p class="setting-note">
        Replay Player · v0.3 preview · the web interface. Playback, tracking and downloads are
        handled natively; this screen only reads and asks. Replay server stories and Moments come
        later.
      </p>
    </section>
  </div>
</main>
