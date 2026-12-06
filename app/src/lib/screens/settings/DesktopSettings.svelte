<script lang="ts">
  import { onMount } from 'svelte';
  import { settings } from '../../stores/settings.svelte';
  import { desktopApi, isDesktop } from '../../desktop';
  import type { DesktopPlatformInfo } from '../../desktop';

  let desktopInfo = $state<DesktopPlatformInfo | null>(null);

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
    if (!isDesktop || !desktopApi) return;
    void desktopApi
      .platformInfo()
      .then((info) => (desktopInfo = info))
      .catch(() => undefined);
  });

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
</script>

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
