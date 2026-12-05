<script lang="ts">
  import { onMount } from 'svelte';
  import { DotMatrix } from '../dots/DotMatrix';
  import { settings } from '../stores/settings.svelte';

  let {
    url = '',
    seed = 'header',
    spacing = 7,
  }: { url?: string; seed?: string; spacing?: number } = $props();

  let canvas = $state<HTMLCanvasElement | null>(null);
  let matrix: DotMatrix | null = null;

  onMount(() => {
    if (!canvas) return;
    matrix = new DotMatrix({ canvas, spacing, motion: settings.s.backgroundMotion });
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

  $effect(() => {
    matrix?.setMotion(settings.s.backgroundMotion);
  });
</script>

<canvas class="halftone-head" bind:this={canvas} aria-hidden="true"></canvas>
