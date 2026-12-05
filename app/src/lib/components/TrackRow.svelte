<script lang="ts">
  import type { Song } from '../api/subsonic';
  import { clock } from '../format';
  import { player } from '../stores/player.svelte';
  import { library } from '../stores/library.svelte';
  import { downloads } from '../stores/downloads.svelte';
  import { songMenu } from '../stores/song-menu.svelte';
  import { playlistManager } from '../stores/playlist-manager.svelte';
  import { longpress } from '../actions/longpress';
  import { swipe } from '../actions/swipe';
  import { playNext } from '../play';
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
    meta,
  }: {
    song: Song;
    index?: number;
    onplay: () => void;
    onremove?: () => void;
    art?: boolean;
    showArtist?: boolean;
    number?: boolean;
    stagger?: number;
    /** Override the right-hand label (e.g. play count and minutes instead of the duration). */
    meta?: string;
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

<div
  class="track"
  class:is-current={isCurrent}
  class:stagger-item={stagger !== undefined}
  style:--stagger={stagger ?? 0}
  use:swipe={{
    onRight: () => void playNext([song]),
    onLeft: () => playlistManager.open(song),
  }}
>
  <button
    class="track-hit"
    aria-label={`Play ${song.title} by ${song.artist ?? ''}`}
    use:longpress={{ onLongPress: (_source, point) => songMenu.open(song, point) }}
    onclick={activate}
  >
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
    {#if song.album}
      <span class="track-album">{song.album}</span>
    {/if}
    <span class="track-dur" class:track-meta={Boolean(meta)}>{meta ?? (song.duration ? clock(song.duration * 1000) : '')}</span>
  </button>
  {#if onremove}
    <button class="track-more" aria-label={`Remove ${song.title}`} title="Remove" onclick={remove}>
      <Icon name="x" size={16} />
    </button>
  {/if}
</div>
