<script lang="ts">
  import { updates } from '../stores/updates.svelte';
  import { ui } from '../stores/ui.svelte';
</script>

{#if updates.bannerVisible && updates.latest}
  <div class="update-banner" role="status" aria-live="polite">
    <button
      class="update-banner-text update-banner-open"
      onclick={() => ui.openSettings('updates')}
    >
      Update {updates.latest?.versionName} available
    </button>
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

<style>
  .update-banner-open {
    text-align: left;
  }
</style>
