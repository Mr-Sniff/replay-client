<script lang="ts">
  import type { CastDevice } from '../native/player';
  import { ReplayPlayer } from '../native/player';
  import { castSheet } from '../stores/cast-sheet.svelte';
  import { player } from '../stores/player.svelte';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import { isDesktop } from '../desktop';
  import Icon from './Icon.svelte';
  import Sheet from './Sheet.svelte';

  let devices = $state<CastDevice[]>([]);
  let scanning = $state(false);
  let loaded = $state(false);
  let busy = $state('');

  const cast = $derived(player.state.cast);
  const thisLabel = $derived(isDesktop ? 'This computer' : 'This phone');

  $effect(() => {
    if (!castSheet.open) return;
    let disposed = false;
    devices = [];
    scanning = true;
    loaded = false;
    const registered = ReplayPlayer.addListener('castDevices', (event) => {
      if (disposed) return;
      devices = event.devices ?? [];
      scanning = Boolean(event.scanning);
      loaded = true;
    }).catch(() => undefined);
    void ReplayPlayer.startCastDiscovery().catch((err) => {
      if (!disposed) toast.error(friendlyError(err));
    });
    return () => {
      disposed = true;
      void registered.then((handle) => handle?.remove()).catch(() => undefined);
      void ReplayPlayer.stopCastDiscovery().catch(() => undefined);
    };
  });

  function isActive(device: CastDevice): boolean {
    return Boolean(
      cast?.active &&
        cast?.deviceName === device.name &&
        cast?.type === device.type,
    );
  }

  function kindLabel(device: CastDevice): string {
    if (device.type === 'chromecast') return 'Chromecast';
    return device.model ? `DLNA · ${device.model}` : 'DLNA';
  }

  async function choosePhone(): Promise<void> {
    if (busy) return;
    busy = 'phone';
    try {
      await ReplayPlayer.stopCasting();
      castSheet.close();
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      busy = '';
    }
  }

  async function choose(device: CastDevice): Promise<void> {
    if (busy) return;
    busy = device.id;
    try {
      if (cast?.active) await ReplayPlayer.stopCasting();
      await ReplayPlayer.castTo({ id: device.id });
      castSheet.close();
    } catch (err) {
      const message = friendlyError(err);
      toast.error(/wi-fi|wifi/i.test(message) ? message : `Couldn't reach ${device.name}`);
    } finally {
      busy = '';
    }
  }
</script>

<Sheet open={castSheet.open} title="Play on" onclose={() => castSheet.close()}>
  <div class="cast-list">
    <button
      class="cast-row"
      class:active={!cast?.active}
      disabled={busy === 'phone'}
      onclick={() => void choosePhone()}
    >
      <span class="cast-icon"><Icon name={isDesktop ? 'desktop' : 'phone'} size={20} /></span>
      <span class="cast-main">
        <span class="cast-name">{thisLabel}</span>
        <span class="cast-kind">Play through the speaker or headphones</span>
      </span>
      {#if !cast?.active}
        <span class="cast-badge">Here</span>
      {:else}
        <Icon name="chevronRight" size={16} />
      {/if}
    </button>

    {#if devices.length}
      {#each devices as device (device.id)}
        <button
          class="cast-row"
          class:active={isActive(device)}
          disabled={busy === device.id}
          onclick={() => void choose(device)}
        >
          <span class="cast-icon"><Icon name="cast" size={20} /></span>
          <span class="cast-main">
            <span class="cast-name">{device.name}</span>
            <span class="cast-kind">{kindLabel(device)}</span>
          </span>
          {#if isActive(device)}
            <span class="cast-badge">Playing</span>
          {:else if busy === device.id}
            <span class="spinner small"></span>
          {:else}
            <Icon name="chevronRight" size={16} />
          {/if}
        </button>
      {/each}
    {/if}

    {#if scanning || !loaded}
      <div class="cast-scan">
        <span class="spinner small"></span>
        Looking for Chromecast and DLNA devices…
      </div>
    {:else if !devices.length}
      <p class="cast-empty">
        No cast devices found yet. Keep this open: devices on your Wi-Fi appear as they answer.
      </p>
    {/if}

    <p class="cast-note">
      {isDesktop ? 'This computer' : 'Your phone'} relays the audio, so the TV never needs to reach
      your music server.
    </p>
  </div>
</Sheet>

<style>
  .cast-list {
    display: flex;
    flex-direction: column;
    gap: 8px;
    padding-bottom: 8px;
  }
  .cast-row {
    display: flex;
    align-items: center;
    gap: 12px;
    width: 100%;
    padding: 12px;
    text-align: left;
    border: 1px solid var(--hairline);
    border-radius: 16px;
    background: rgba(255, 255, 255, 0.025);
    color: var(--text-1);
  }
  .cast-row:disabled {
    opacity: 0.6;
  }
  .cast-row.active {
    border-color: var(--tint-1);
    background: var(--tint-1-soft);
  }
  .cast-icon {
    display: grid;
    place-items: center;
    width: 38px;
    height: 38px;
    border-radius: 12px;
    background: var(--tint-1-soft);
    color: var(--tint-1);
    flex: none;
  }
  .cast-main {
    display: flex;
    flex-direction: column;
    min-width: 0;
    flex: 1;
  }
  .cast-name {
    font-weight: 600;
    font-size: 15px;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cast-kind {
    font-size: 12px;
    color: var(--text-2);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cast-badge {
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--tint-1);
    border: 1px solid var(--tint-1);
    border-radius: 999px;
    padding: 3px 9px;
    white-space: nowrap;
  }
  .cast-scan,
  .cast-empty {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 12px 4px;
    font-size: 13px;
    line-height: 1.5;
    color: var(--text-2);
  }
  .cast-empty {
    display: block;
  }
  .cast-note {
    margin: 4px 2px 0;
    font-size: 11.5px;
    line-height: 1.5;
    color: var(--text-2);
  }
  .spinner.small {
    width: 16px;
    height: 16px;
    border-width: 2px;
  }
</style>
