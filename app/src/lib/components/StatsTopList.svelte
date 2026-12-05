<script lang="ts">
  import type { TopItem } from '../stats/compute';
  import { humanDuration, plural } from '../format';
  import { isDesktop } from '../desktop';

  let {
    items,
    onpick,
  }: {
    items: TopItem[];
    onpick?: (item: TopItem, event: MouseEvent) => void;
  } = $props();

  const max = $derived(Math.max(1, ...items.map((item) => item.ms)));
  /** Phones show a compact top five; desktop cards have room for the whole list. */
  const limit = 5;
  let expanded = $state(false);
  const short = $derived(!isDesktop && !expanded && items.length > limit);
  const shown = $derived(short ? items.slice(0, limit) : items);
</script>

<div class="st-list">
  {#each shown as item (item.id)}
    <button class="st-row" onclick={(event) => onpick?.(item, event)}>
      <span class="st-row-main">
        <span class="st-row-title">{item.title}</span>
        {#if item.sub}<span class="st-row-sub">{item.sub}</span>{/if}
        <span class="st-bar">
          <i style={`width:${Math.max(3, Math.round((item.ms / max) * 100))}%`}></i>
        </span>
      </span>
      <span class="st-row-value">
        {humanDuration(item.ms)}
        <small>{item.plays} {plural(item.plays, 'play')}</small>
      </span>
    </button>
  {/each}
</div>

{#if !isDesktop && items.length > limit}
  <button class="st-showall" aria-expanded={expanded} onclick={() => (expanded = !expanded)}>
    {expanded ? 'Show less' : `Show all ${items.length}`}
  </button>
{/if}
