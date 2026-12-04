<script lang="ts">
  import { onDestroy, untrack } from 'svelte';
  import { ReplayPlayer } from '../native/player';
  import { player } from '../stores/player.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import Cover from './Cover.svelte';
  import Icon from './Icon.svelte';

  interface CoverLayer {
    key: string;
    url: string;
    leaving: boolean;
  }
  interface TextLayer {
    key: string;
    title: string;
    artist: string;
    leaving: boolean;
  }

  const current = $derived(player.state.current);
  const pct = $derived(player.progress * 100);

  let coverLayers = $state<CoverLayer[]>([]);
  let textLayers = $state<TextLayer[]>([]);
  let seq = 0;
  let lastId = '';
  let timer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    const track = current;
    if (!track) {
      lastId = '';
      coverLayers = [];
      textLayers = [];
      return;
    }
    const url = track.coverUrl ?? '';
    if (track.id === lastId) {
      const at = untrack(() => coverLayers.findIndex((layer) => !layer.leaving));
      if (at >= 0 && untrack(() => coverLayers[at]?.url) !== url) {
        coverLayers = coverLayers.map((layer, index) => (index === at ? { ...layer, url } : layer));
      }
      return;
    }
    const oldCovers = untrack(() => coverLayers).map((layer) => ({ ...layer, leaving: true }));
    const oldTexts = untrack(() => textLayers).map((layer) => ({ ...layer, leaving: true }));
    seq += 1;
    const key = `${track.id}:${seq}`;
    coverLayers = [...oldCovers, { key, url, leaving: false }];
    textLayers = [
      ...oldTexts,
      { key, title: track.title, artist: track.artist, leaving: false },
    ];
    lastId = track.id;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      coverLayers = coverLayers.filter((layer) => !layer.leaving);
      textLayers = textLayers.filter((layer) => !layer.leaving);
      timer = null;
    }, 300);
  });

  onDestroy(() => {
    if (timer) clearTimeout(timer);
  });

  async function toggle(): Promise<void> {
    try {
      await ReplayPlayer.toggle();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }
</script>

{#if current}
  <div class="mini">
    <button
      class="mini-open"
      aria-label={`Open now playing: ${current.title} by ${current.artist}`}
      onclick={() => ui.openNowPlaying()}
    >
      <span class="mini-art">
        {#each coverLayers as layer (layer.key)}
          <span class="mini-art-layer" class:leaving={layer.leaving}>
            <Cover url={layer.url} alt="" />
          </span>
        {/each}
      </span>
      <span class="mini-text">
        {#each textLayers as layer (layer.key)}
          <span class="mini-text-layer" class:leaving={layer.leaving} aria-hidden={layer.leaving || undefined}>
            <span class="mini-title">{layer.title}</span>
            <span class="mini-artist">{layer.artist}</span>
          </span>
        {/each}
      </span>
    </button>
    <button
      class="mini-play"
      aria-label={player.state.playing ? `Pause ${current.title}` : `Play ${current.title}`}
      onclick={toggle}
    >
      <Icon name={player.state.playing ? 'pause' : 'play'} size={18} />
    </button>
    <div class="mini-progress" aria-hidden="true"><i style={`width:${pct.toFixed(2)}%`}></i></div>
  </div>
{/if}
