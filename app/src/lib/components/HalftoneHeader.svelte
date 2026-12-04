<script lang="ts">
  import { onMount } from 'svelte';
  import { DotMatrix } from '../dots/DotMatrix';

  let {
    url = '',
    seed = 'header',
    spacing = 7,
  }: { url?: string; seed?: string; spacing?: number } = $props();

  let canvas = $state<HTMLCanvasElement | null>(null);
  let matrix: DotMatrix | null = null;

  onMount(() => {
    if (!canvas) return;
    matrix = new DotMatrix({ canvas, spacing });
    matrix.setPlaying(false);
    if (url) void matrix.setCover(url, seed);
    return () => {
      matrix?.destroy();
      matrix = null;
    };
  });

  $effect(() => {
    if (matrix && url) void matrix.setCover(url, seed);
  });
</script>

<canvas class="halftone-head" bind:this={canvas} aria-hidden="true"></canvas>
