<script lang="ts">
  import type { TopItem } from '../stats/compute';
  import { humanDuration, plural } from '../format';

  let { items, onpick }: { items: TopItem[]; onpick?: (item: TopItem) => void } = $props();

  const max = $derived(Math.max(1, ...items.map((item) => item.ms)));
</script>

<div class="st-list">
  {#each items as item (item.id)}
    <button class="st-row" onclick={() => onpick?.(item)}>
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
