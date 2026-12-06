<script lang="ts">
  import { ReplayPlayer } from '../../native/player';
  import { auth } from '../../stores/auth.svelte';
  import { settings } from '../../stores/settings.svelte';
  import { toast } from '../../stores/toast.svelte';
  import { friendlyError } from '../../api/subsonic';

  let deviceName = $state(settings.s.deviceName);

  const session = $derived(auth.session);

  async function saveDevice(): Promise<void> {
    const name = deviceName.trim();
    if (!name || name === settings.s.deviceName) {
      deviceName = settings.s.deviceName;
      return;
    }
    await settings.patch({ deviceName: name });
    toast.show('Device name saved');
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
