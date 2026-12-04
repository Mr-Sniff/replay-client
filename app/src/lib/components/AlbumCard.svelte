<script lang="ts">
  import type { Album } from '../api/subsonic';
  import { ui } from '../stores/ui.svelte';
  import { albumArt } from '../api/art';
  import Cover from './Cover.svelte';

  let { album }: { album: Album } = $props();
</script>

<button
  class="gcard"
  aria-label={`${album.name} by ${album.artist ?? 'unknown artist'}`}
  onclick={() => ui.openAlbum(album.id)}
>
  <Cover url={albumArt(album, 400)} alt="" />
  <span class="gcard-title">{album.name}</span>
  {#if album.artist}
    <span class="gcard-artist">{album.artist}</span>
  {/if}
  <span class="gcard-meta">
    {album.year ? `${album.year} · ` : ''}{album.songCount ?? 0}
    {album.songCount === 1 ? 'track' : 'tracks'}
  </span>
</button>
