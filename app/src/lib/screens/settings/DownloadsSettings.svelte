<script lang="ts">
  import { onMount } from 'svelte';
  import { ReplayPlayer } from '../../native/player';
  import { settings, LIMIT_PRESETS } from '../../stores/settings.svelte';
  import { downloads } from '../../stores/downloads.svelte';
  import { ui } from '../../stores/ui.svelte';
  import { toast } from '../../stores/toast.svelte';
  import { friendlyError } from '../../api/subsonic';
  import { formatBytes, plural } from '../../format';
  import Icon from '../../components/Icon.svelte';

  onMount(() => {
    void downloads.refresh();
  });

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
</script>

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
