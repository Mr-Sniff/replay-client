<script lang="ts">
  import { onMount } from 'svelte';

  let {
    options,
    value,
    onchange,
    label = 'View',
  }: {
    options: { value: string; label: string }[];
    value: string;
    onchange: (value: string) => void;
    label?: string;
  } = $props();

  let wrap = $state<HTMLDivElement | null>(null);
  let pillStyle = $state('width: 0px; transform: translateX(0);');

  function measure(): void {
    const root = wrap;
    if (!root) return;
    const index = options.findIndex((option) => option.value === value);
    const el = root.querySelectorAll<HTMLButtonElement>('.segbtn')[index];
    if (!el) return;
    pillStyle = `transform: translateX(${el.offsetLeft}px); width: ${el.offsetWidth}px;`;
  }

  $effect(() => {
    void value;
    void options.length;
    const frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  });

  onMount(() => {
    measure();
    if (!wrap) return;
    const observer = new ResizeObserver(() => measure());
    observer.observe(wrap);
    return () => observer.disconnect();
  });
</script>

<div class="seg" bind:this={wrap} role="group" aria-label={label}>
  <span class="seg-pill" style={pillStyle} aria-hidden="true"></span>
  {#each options as option (option.value)}
    <button
      class="segbtn"
      class:on={value === option.value}
      aria-pressed={value === option.value}
      onclick={() => onchange(option.value)}
    >
      {option.label}
    </button>
  {/each}
</div>
