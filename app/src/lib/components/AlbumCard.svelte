<script lang="ts">
  import type { Album } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import Cover from './Cover.svelte';

  let { album }: { album: Album } = $props();

  const coverUrl = $derived(
    album.coverArt && auth.client ? auth.client.getCoverArt(album.coverArt, 400) : '',
  );

  function open(): void {
    ui.openAlbum(album.id);
  }
</script>

<div
  class="album-card"
  role="button"
  tabindex="0"
  aria-label={`Open ${album.name}`}
  onclick={open}
  onkeydown={(e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault();
      open();
    }
  }}
>
  <Cover url={coverUrl} alt="" className="card-cover" />
  <div class="card-text">
    <span class="card-title">{album.name}</span>
    <span class="card-sub">
      {album.artist ?? ''}{album.year ? ` · ${album.year}` : ''}
    </span>
  </div>
</div>
