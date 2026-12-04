<script lang="ts">
  import type { Song } from '../api/subsonic';
  import { clock } from '../format';
  import { player } from '../stores/player.svelte';
  import { library } from '../stores/library.svelte';
  import { downloads } from '../stores/downloads.svelte';
  import { songMenu } from '../stores/song-menu.svelte';
  import { songArt } from '../api/art';
  import Cover from './Cover.svelte';
  import Icon from './Icon.svelte';

  let {
    song,
    index = 0,
    onplay,
    onremove,
    art = false,
    showArtist = false,
    number = true,
    stagger,
  }: {
    song: Song;
    index?: number;
    onplay: () => void;
    onremove?: () => void;
    art?: boolean;
    showArtist?: boolean;
    number?: boolean;
    stagger?: number;
  } = $props();

  const isCurrent = $derived(player.isCurrent(song.id));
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

<div class="track" class:is-current={isCurrent} class:stagger-item={stagger !== undefined} style:--stagger={stagger ?? 0}>
  <button class="track-hit" aria-label={`Play ${song.title} by ${song.artist ?? ''}`} onclick={activate}>
    {#if art}
      <Cover url={songArt(song, 80)} alt="" className="s40" />
    {:else if number}
      <span class="track-no">
        {#if isCurrent}
          <Icon name="activity" size={14} />
        {:else}
          {String(index + 1).padStart(2, '0')}
        {/if}
      </span>
    {/if}
    <span class="track-main">
      <span class="track-title">
        {song.title}
        {#if starred}<span class="tr-star" aria-label="Starred">★</span>{/if}
        {#if downloaded}<span class="tr-dl" title="Downloaded"><Icon name="download" size={12} /></span>{/if}
      </span>
      {#if showArtist && song.artist}
        <span class="track-artist">{song.artist}{song.album ? ` · ${song.album}` : ''}</span>
      {/if}
    </span>
    <span class="track-dur">{song.duration ? clock(song.duration * 1000) : ''}</span>
  </button>
  {#if onremove}
    <button class="track-more" aria-label={`Remove ${song.title}`} title="Remove" onclick={remove}>
      <Icon name="x" size={16} />
    </button>
  {/if}
  <button
    class="track-more"
    aria-label={`More options for ${song.title}`}
    onclick={(event) => {
      event.stopPropagation();
      songMenu.open(song);
    }}
  >
    <Icon name="more" size={18} />
  </button>
</div>
