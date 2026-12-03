<script lang="ts">
  const ICONS: Record<string, string> = {
    home: '<path d="M4 10.6 12 4l8 6.6V20a1 1 0 0 1-1 1h-4.6v-6.2H9.6V21H5a1 1 0 0 1-1-1z"/>',
    library:
      '<path d="M5 4.4v15.2M9.6 4.4v15.2M14.2 5.1l4.6 14.1"/>',
    search: '<circle cx="10.6" cy="10.6" r="5.8"/><path d="M14.9 14.9l4.3 4.3"/>',
    replay:
      '<path d="M4.6 9.4A8 8 0 1 1 4 13"/><path d="M4.6 4.4v5h5"/><path d="M12 8.2v4.3l3 1.8"/>',
    settings:
      '<circle cx="12" cy="12" r="3.1"/><path d="M12 3.4v2M12 18.6v2M4.9 7.5l1.7 1M17.4 15.5l1.7 1M4.9 16.5l1.7-1M17.4 8.5l1.7-1"/>',
    play: '<path d="M7.4 4.6v14.8L19.6 12z" fill="currentColor" stroke="none"/>',
    pause:
      '<path d="M6.8 4.6h3.4v14.8H6.8zM13.8 4.6h3.4v14.8h-3.4z" fill="currentColor" stroke="none"/>',
    next: '<path d="M5.6 5v14l9-7z" fill="currentColor" stroke="none"/><path d="M17.4 5v14" stroke-width="2.2"/>',
    prev: '<path d="M18.4 5v14l-9-7z" fill="currentColor" stroke="none"/><path d="M6.6 5v14" stroke-width="2.2"/>',
    shuffle: '<path d="M3.6 6.4h3.1l3.4 4.5M3.6 17.6h3.1l9.2-11.2h3.9"/><path d="M17.4 3.9l2.8 2.5-2.8 2.5M17.4 14.7l2.8 2.5-2.8 2.5"/><path d="M14.4 15.4l1.5 1.9h3.5"/>',
    repeat: '<path d="M4.2 11.6V9.4a3 3 0 0 1 3-3h10.3"/><path d="M15.2 3.8l2.4 2.6-2.4 2.6"/><path d="M19.8 12.4v2.2a3 3 0 0 1-3 3H6.5"/><path d="M8.8 20.2l-2.4-2.6 2.4-2.6"/>',
    heart:
      '<path d="M12 20s-7.2-4.4-7.2-9.4A4.1 4.1 0 0 1 12 7.7a4.1 4.1 0 0 1 7.2 2.9C19.2 15.6 12 20 12 20z"/>',
    heartFilled:
      '<path d="M12 20s-7.2-4.4-7.2-9.4A4.1 4.1 0 0 1 12 7.7a4.1 4.1 0 0 1 7.2 2.9C19.2 15.6 12 20 12 20z" fill="currentColor" stroke="none"/>',
    more: '<circle cx="5.4" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="18.6" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
    download: '<path d="M12 3.8v11.4"/><path d="M7.7 11.2 12 15.4l4.3-4.2"/><path d="M4.4 19.6h15.2"/>',
    queued:
      '<path d="M4.4 7h9M4.4 12h6.4M4.4 17h4.4"/><path d="M15 9.4v9.2"/><path d="M15 9.4l4.2-1.2v9.2" />',
    check: '<path d="M4.8 12.6l4.6 4.4L19.2 6.8"/>',
    close: '<path d="M6 6l12 12M18 6L6 18"/>',
    chevronDown: '<path d="M5.8 9.2 12 15.4l6.2-6.2"/>',
    chevronUp: '<path d="M5.8 14.8 12 8.6l6.2 6.2"/>',
    chevronRight: '<path d="M9.2 5.8 15.4 12l-6.2 6.2"/>',
    chevronLeft: '<path d="M14.8 5.8 8.6 12l6.2 6.2"/>',
    queue: '<path d="M4.4 6.4h11M4.4 11.2h11M4.4 16h7"/><path d="M16.4 13.2v7l5-3.5z" fill="currentColor" stroke="none"/>',
    lyrics:
      '<path d="M5 5.4h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-7.2L7 20.4v-4H5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z"/><path d="M8 9.2h8M8 12.4h5"/>',
    trash:
      '<path d="M4.6 7h14.8M9.4 7V4.8h5.2V7M6.6 7l.9 12.2a1 1 0 0 0 1 .9h7a1 1 0 0 0 1-.9L17.4 7"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    arrowUp: '<path d="M12 19V5M5.8 11.2 12 5l6.2 6.2"/>',
    arrowDown: '<path d="M12 5v14M5.8 12.8 12 19l6.2-6.2"/>',
    wifi: '<path d="M3.4 9.4a13 13 0 0 1 17.2 0M6.4 12.6a8.4 8.4 0 0 1 11.2 0M9.4 15.8a4 4 0 0 1 5.2 0"/><circle cx="12" cy="19" r="1.1" fill="currentColor" stroke="none"/>',
    offline:
      '<path d="M4 4l16 16"/><path d="M3.4 9.4a13 13 0 0 1 6.5-3M14.6 6.7a13 13 0 0 1 6 2.7M6.4 12.6a8.4 8.4 0 0 1 3.2-1.8M14.6 11a8.4 8.4 0 0 1 3 1.6M9.4 15.8a4 4 0 0 1 5.2 0"/><circle cx="12" cy="19" r="1.1" fill="currentColor" stroke="none"/>',
    disc: '<circle cx="12" cy="12" r="8.4"/><circle cx="12" cy="12" r="2.2"/>',
    user: '<circle cx="12" cy="8.4" r="3.6"/><path d="M4.8 20a7.2 7.2 0 0 1 14.4 0"/>',
    clock: '<circle cx="12" cy="12" r="8.4"/><path d="M12 7.4V12l3 1.9"/>',
    log: '<path d="M5.2 4.4h13.6v15.2H5.2z"/><path d="M8.4 8.6h7.2M8.4 12h7.2M8.4 15.4h4.4"/>',
    sparkle:
      '<path d="M12 3.4l1.7 4.6 4.6 1.7-4.6 1.7L12 16l-1.7-4.6L5.7 9.7l4.6-1.7z"/><path d="M18.4 15.2l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8z"/>',
    cloud: '<path d="M7.4 18.4h9.4a3.8 3.8 0 0 0 .5-7.6 5.4 5.4 0 0 0-10.4 1.2 3.2 3.2 0 0 0 .5 6.4z"/>',
    radio: '<circle cx="12" cy="12" r="2.2"/><path d="M7.4 7.4a6.5 6.5 0 0 0 0 9.2M16.6 16.6a6.5 6.5 0 0 0 0-9.2"/><path d="M4.4 4.4a10.8 10.8 0 0 0 0 15.2M19.6 19.6a10.8 10.8 0 0 0 0-15.2"/>',
    sort: '<path d="M4.6 7.4h14.8M7 12h10M9.4 16.6h5.2"/>',
    filter: '<path d="M4 6.4h16l-6.2 7.2v5.4l-3.6 1.8v-7.2z"/>',
  };

  let { name, size = 20 }: { name: string; size?: number } = $props();
</script>

<svg
  class="icon"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="1.7"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <!-- eslint-disable-next-line svelte/no-at-html-tags -->
  {@html ICONS[name] ?? ''}
</svg>
