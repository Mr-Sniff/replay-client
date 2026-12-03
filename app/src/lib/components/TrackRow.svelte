<script lang="ts">
  import type { Song } from '../api/subsonic';
  import { clock } from '../format';
  import { player } from '../stores/player.svelte';
  import { library } from '../stores/library.svelte';
  import { downloads } from '../stores/downloads.svelte';
  import { songMenu } from '../stores/song-menu.svelte';
  import Icon from './Icon.svelte';

  let {
    song,
    index = 0,
    onplay,
    onremove,
  }: {
    song: Song;
    index?: number;
    onplay: () => void;
    onremove?: () => void;
  } = $props();

  const isCurrent = $derived(player.isCurrent(song.id));
  const isPlaying = $derived(player.isPlayingId(song.id));
  const starred = $derived(library.isStarred(song.id, Boolean(song.starred)));
  const downloaded = $derived(Boolean(downloads.byId(song.id)));

  function activate(): void {
    onplay();
  }

  function remove(event: MouseEvent): void {
    event.stopPropagation();
    onremove?.();
  }
</script>

<div
  class="track-row"
  class:current={isCurrent}
  role="button"
  tabindex="0"
  aria-label={`Play ${song.title}`}
  onclick={activate}
  onkeydown={(e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      activate();
    }
  }}
>
  <span class="tr-num" aria-hidden="true">
    {#if isCurrent && isPlaying}
      <Icon name="pause" size={14} />
    {:else if isCurrent}
      <Icon name="play" size={13} />
    {:else}
      {index + 1}
    {/if}
  </span>
  <span class="tr-main">
    <span class="tr-title">
      {song.title}
      {#if starred}<span class="tr-star" aria-label="Starred">★</span>{/if}
      {#if downloaded}<span class="tr-dl" title="Downloaded"><Icon name="download" size={12} /></span>{/if}
    </span>
    <span class="tr-sub">{song.artist ?? ''}{song.album ? ` · ${song.album}` : ''}</span>
  </span>
  <span class="tr-time">{song.duration ? clock(song.duration * 1000) : ''}</span>
  {#if onremove}
    <button
      class="tr-more"
      aria-label={`Remove ${song.title}`}
      title="Remove from playlist"
      onclick={remove}
    >
      <Icon name="close" size={15} />
    </button>
  {/if}
  <button
    class="tr-more"
    aria-label={`More options for ${song.title}`}
    onclick={(e) => {
      e.stopPropagation();
      songMenu.open(song);
    }}
  >
    <Icon name="more" size={17} />
  </button>
</div>
