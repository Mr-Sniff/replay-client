<script lang="ts">
  import type { Album } from '../api/subsonic';
  import AlbumCard from './AlbumCard.svelte';

  let {
    title,
    meta = '',
    albums,
  }: { title: string; meta?: string; albums: Album[] } = $props();
</script>

{#if albums.length}
  <section class="section">
    <div class="sec-head">
      <h2>{title}</h2>
      {#if meta}<span class="sec-meta">{meta}</span>{/if}
    </div>
    <div class="rail">
      {#each albums as album (album.id)}
        <AlbumCard {album} />
      {/each}
    </div>
  </section>
{/if}
