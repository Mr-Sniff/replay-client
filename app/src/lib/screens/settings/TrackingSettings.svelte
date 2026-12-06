<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { ReplayPlayer } from '../../native/player';
  import type { SyncStatus } from '../../native/player';
  import { settings } from '../../stores/settings.svelte';
  import { plural } from '../../format';

  let pending = $state(0);
  let replayServer = $state(settings.s.replayServer);
  let replayToken = $state(settings.s.replayToken);
  let sync = $state<SyncStatus | null>(null);
  let syncing = $state(false);
  let removeSyncListener: (() => void) | undefined;

  onMount(() => {
    void loadPending();
    void loadSync();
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
  });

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

  function setPercent(value: string): void {
    const n = Number(value);
    void settings.patch({ scrobblePercent: Number.isFinite(n) ? Math.max(1, Math.min(100, n)) : 50 });
  }

  function setMaxSeconds(value: string): void {
    const n = Number(value);
    void settings.patch({ scrobbleMaxSeconds: Number.isFinite(n) ? Math.max(30, n) : 240 });
  }
</script>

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
