<script lang="ts">
  let {
    url = '',
    alt = '',
    className = '',
    eager = false,
  }: { url?: string; alt?: string; className?: string; eager?: boolean } = $props();

  let failed = $state(false);

  $effect(() => {
    // reset the error flag when the src changes (rows get reused while scrolling)
    void url;
    failed = false;
  });
</script>

<div class="cover-shape {className}">
  {#if url && !failed}
    <img
      src={url}
      {alt}
      loading={eager ? 'eager' : 'lazy'}
      decoding="async"
      onerror={() => (failed = true)}
    />
  {:else}
    <div class="cover-fallback" aria-hidden="true">
      <span></span>
    </div>
  {/if}
</div>
