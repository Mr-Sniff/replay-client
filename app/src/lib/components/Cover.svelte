<script lang="ts">
  import { viewUrl } from '../api/art';
  import { diagLog, stripQuery } from '../diag';
  /** A square cover. Pass `urls` (2–4) for the playlist collage. */
  let {
    url = '',
    urls = [],
    alt = '',
    className = '',
    eager = false,
  }: {
    url?: string;
    urls?: string[];
    alt?: string;
    className?: string;
    eager?: boolean;
  } = $props();

  let failed = $state(false);
  let retry = $state(0);

  const list = $derived((urls.length ? urls : url ? [url] : []).slice(0, 4));
  const collage = $derived(list.length > 1);

  $effect(() => {
    void url;
    void urls.join('|');
    failed = false;
    retry = 0;
  });

  function srcFor(source: string): string {
    if (!source) return '';
    if (retry === 0) return viewUrl(source);
    return viewUrl(`${source}${source.includes('?') ? '&' : '?'}rp_retry=${retry}`);
  }

  function fail(event?: Event): void {
    const img = event?.currentTarget as HTMLImageElement | null;
    const src = img?.currentSrc || img?.src || '';
    diagLog(`cover failed (attempt ${retry + 1}): ${stripQuery(src)}`);
    if (retry === 0) retry = 1;
    else failed = true;
  }
</script>

<span class="cover {className}" aria-hidden="true">
  {#if collage}
    <span class="collage-grid">
      {#each Array(4) as _, i (i)}
        {@const src = list[i] ?? list[i % Math.max(1, list.length)] ?? ''}
        {#if src && !failed}
          <img src={srcFor(src)} alt="" loading={eager ? 'eager' : 'lazy'} decoding="async" onerror={(event) => fail(event)} />
        {:else}
          <span class="collage-cell"></span>
        {/if}
      {/each}
    </span>
  {:else if list[0] && !failed}
    <img src={srcFor(list[0])} {alt} loading={eager ? 'eager' : 'lazy'} decoding="async" onerror={(event) => fail(event)} />
  {:else}
    <span class="cover-fallback"></span>
  {/if}
</span>
