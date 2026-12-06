<script lang="ts">
  import { updates } from '../../stores/updates.svelte';
  import { formatBytes } from '../../format';
  import { isDesktop } from '../../desktop';
</script>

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
          Set the Replay server first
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
