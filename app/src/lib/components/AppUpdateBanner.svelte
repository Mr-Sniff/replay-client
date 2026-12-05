<script lang="ts">
  import { updates } from '../stores/updates.svelte';
</script>

{#if updates.bannerVisible && updates.latest}
  <div class="update-banner" role="status" aria-live="polite">
    <span class="update-banner-text">Update {updates.latest?.versionName} available</span>
    <button class="update-banner-install" onclick={() => updates.downloadAndInstall()}>
      Install
    </button>
    <button
      class="update-banner-close"
      aria-label="Dismiss update"
      onclick={() => updates.dismissBanner()}
    >
      ×
    </button>
  </div>
{/if}
