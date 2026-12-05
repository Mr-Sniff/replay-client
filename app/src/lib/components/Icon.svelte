<script lang="ts">
  /** One inline icon set: 24 px box, 1.75 stroke, round caps — the 3f language. */
  const ICONS: Record<string, string> = {
    home: '<path d="M4 10.8 12 4l8 6.8V19a1 1 0 0 1-1 1h-4.4v-6H9.4v6H5a1 1 0 0 1-1-1z"/>',
    search: '<circle cx="11" cy="11" r="6.5"/><path d="m16 16 4 4"/>',
    library:
      '<rect x="4" y="4" width="6.6" height="6.6" rx="1.6"/><rect x="13.4" y="4" width="6.6" height="6.6" rx="1.6"/><rect x="4" y="13.4" width="6.6" height="6.6" rx="1.6"/><rect x="13.4" y="13.4" width="6.6" height="6.6" rx="1.6"/>',
    activity: '<path d="M3.5 12h4l2.5-6.5 4 13 2.5-6.5h4"/>',
    log: '<path d="M9.5 6h10.5M9.5 12h10.5M9.5 18h6.5"/><path d="M4.6 6h.01M4.6 12h.01M4.6 18h.01"/>',
    stats: '<path d="M5 20v-7M10 20V7M15 20v-5M20 20V4"/>',
    settings:
      '<path d="M4 7h8M17 7h3M4 17h3M12 17h8"/><circle cx="14.5" cy="7" r="2.2"/><circle cx="9" cy="17" r="2.2"/>',
    shuffle:
      '<path d="M4 7h3.2c1.5 0 2.3.7 3.1 1.8l3.4 4.4c.8 1.1 1.6 1.8 3.1 1.8H20M17 4l3 3-3 3M4 17h3.2c1.5 0 2.3-.7 3.1-1.8l.9-1.2M14.6 9.3l.5-.7c.8-1.1 1.6-1.8 3.1-1.8H20M17 14l3 3-3 3"/>',
    repeat:
      '<path d="M17 4l3 3-3 3"/><path d="M4 11V9a2 2 0 0 1 2-2h14"/><path d="M7 20l-3-3 3-3"/><path d="M20 13v2a2 2 0 0 1-2 2H4"/>',
    chevronDown: '<path d="m6 9.5 6 6 6-6"/>',
    chevronLeft: '<path d="m14.5 6-6 6 6 6"/>',
    chevronRight: '<path d="m9.5 6 6 6-6 6"/>',
    chevronUp: '<path d="m6 14.5 6-6 6 6"/>',
    download: '<path d="M12 4v11M7.5 10.5 12 15l4.5-4.5"/><path d="M5 19h14"/>',
    sort: '<path d="M8 4v16M5 17l3 3 3-3"/><path d="M16 20V4M13 7l3-3 3 3"/>',
    x: '<path d="m6 6 12 12M18 6 6 18"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    expand: '<path d="M9 4H4v5M15 4h5v5M20 15v5h-5M4 15v5h5"/>',
    check: '<path d="m5 12.5 4.5 4.5L19 7.5"/>',
    play: '<path d="M8.4 5.9c0-.8.9-1.3 1.6-.9l9.2 6.1c.6.4.6 1.3 0 1.7l-9.2 6.1c-.7.4-1.6-.1-1.6-.9z" fill="currentColor" stroke="none"/>',
    pause:
      '<rect x="6.5" y="5" width="4" height="14" rx="2" fill="currentColor" stroke="none"/><rect x="13.5" y="5" width="4" height="14" rx="2" fill="currentColor" stroke="none"/>',
    prev: '<rect x="5" y="5" width="3" height="14" rx="1.5" fill="currentColor" stroke="none"/><path d="M19 6.6v10.8c0 .8-.9 1.3-1.6.8l-8.2-5.4a1 1 0 0 1 0-1.6l8.2-5.4c.7-.5 1.6 0 1.6.8z" fill="currentColor" stroke="none"/>',
    next: '<rect x="16" y="5" width="3" height="14" rx="1.5" fill="currentColor" stroke="none"/><path d="M5 6.6v10.8c0 .8.9 1.3 1.6.8l8.2-5.4a1 1 0 0 0 0-1.6L6.6 5.8C5.9 5.3 5 5.8 5 6.6z" fill="currentColor" stroke="none"/>',
    queue: '<path d="M4 6.5h10M4 11h10M4 15.5h6"/><path d="M16.5 12.5v7l4.5-3.5z" fill="currentColor" stroke="none"/>',
    lyrics:
      '<path d="M5 5.4h14a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1h-7.2L7 20.4v-4H5a1 1 0 0 1-1-1v-9a1 1 0 0 1 1-1z"/><path d="M8 9.2h8M8 12.4h5"/>',
    plus: '<path d="M12 5v14M5 12h14"/>',
    heart:
      '<path d="M12 20s-7.2-4.4-7.2-9.4A4.1 4.1 0 0 1 12 7.7a4.1 4.1 0 0 1 7.2 2.9C19.2 15.6 12 20 12 20z"/>',
    heartFilled:
      '<path d="M12 20s-7.2-4.4-7.2-9.4A4.1 4.1 0 0 1 12 7.7a4.1 4.1 0 0 1 7.2 2.9C19.2 15.6 12 20 12 20z" fill="currentColor" stroke="none"/>',
    more: '<circle cx="5.4" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="12" cy="12" r="1.5" fill="currentColor" stroke="none"/><circle cx="18.6" cy="12" r="1.5" fill="currentColor" stroke="none"/>',
    clock: '<circle cx="12" cy="12" r="8.4"/><path d="M12 7.4V12l3 1.9"/>',
    moon: '<path d="M20 14.6A8.2 8.2 0 0 1 9.4 4 8.4 8.4 0 1 0 20 14.6z"/>',
    offline:
      '<path d="M4 4l16 16"/><path d="M3.4 9.4a13 13 0 0 1 6.5-3M14.6 6.7a13 13 0 0 1 6 2.7M6.4 12.6a8.4 8.4 0 0 1 3.2-1.8M14.6 11a8.4 8.4 0 0 1 3 1.6M9.4 15.8a4 4 0 0 1 5.2 0"/><circle cx="12" cy="19" r="1.1" fill="currentColor" stroke="none"/>',
    wifi: '<path d="M3.5 9.5a13 13 0 0 1 17 0M6.5 12.5a8.5 8.5 0 0 1 11 0M9.5 15.5a4 4 0 0 1 5 0"/><circle cx="12" cy="18.5" r="1" fill="currentColor" stroke="none"/>',
    edit: '<path d="M14.5 5.5l4 4"/><path d="M4 20l1-4.5L15.8 4.7a1.4 1.4 0 0 1 2 0l1.5 1.5a1.4 1.4 0 0 1 0 2L8.5 19 4 20z"/>',
    trash:
      '<path d="M4.6 7h14.8M9.4 7V4.8h5.2V7M6.6 7l.9 12.2a1 1 0 0 0 1 .9h7a1 1 0 0 0 1-.9L17.4 7"/>',
    arrowUp: '<path d="M12 19V5M5.8 11.2 12 5l6.2 6.2"/>',
    arrowDown: '<path d="M12 5v14M5.8 12.8 12 19l6.2-6.2"/>',
    queued: '<path d="M4.4 7h9M4.4 12h6.4M4.4 17h4.4"/><path d="M15 9.4v9.2"/><path d="M15 9.4l4.2-1.2v9.2"/>',
    disc: '<circle cx="12" cy="12" r="8.4"/><circle cx="12" cy="12" r="2.2"/>',
    user: '<circle cx="12" cy="8.4" r="3.6"/><path d="M4.8 20a7.2 7.2 0 0 1 14.4 0"/>',
    sparkle:
      '<path d="M12 3.4l1.7 4.6 4.6 1.7-4.6 1.7L12 16l-1.7-4.6L5.7 9.7l4.6-1.7z"/><path d="M18.4 15.2l.8 2.1 2.1.8-2.1.8-.8 2.1-.8-2.1-2.1-.8 2.1-.8z"/>',
    cloud: '<path d="M7.4 18.4h9.4a3.8 3.8 0 0 0 .5-7.6 5.4 5.4 0 0 0-10.4 1.2 3.2 3.2 0 0 0 .5 6.4z"/>',
    radio: '<circle cx="12" cy="12" r="2.2"/><path d="M7.4 7.4a6.5 6.5 0 0 0 0 9.2M16.6 16.6a6.5 6.5 0 0 0 0-9.2"/><path d="M4.4 4.4a10.8 10.8 0 0 0 0 15.2M19.6 19.6a10.8 10.8 0 0 0 0-15.2"/>',
    filter: '<path d="M4 6.4h16l-6.2 7.2v5.4l-3.6 1.8v-7.2z"/>',
    refresh: '<path d="M20 11a8 8 0 1 0-2.3 6.1"/><path d="M20 5v6h-6"/>',
    copy:
      '<rect x="8.4" y="8.4" width="11.2" height="11.2" rx="2"/><path d="M15.6 8.4V6.4a2 2 0 0 0-2-2H6.4a2 2 0 0 0-2 2v7.2a2 2 0 0 0 2 2h2"/>',
    grip:
      '<circle cx="9" cy="6" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="6" r="1.1" fill="currentColor" stroke="none"/><circle cx="9" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="12" r="1.1" fill="currentColor" stroke="none"/><circle cx="9" cy="18" r="1.1" fill="currentColor" stroke="none"/><circle cx="15" cy="18" r="1.1" fill="currentColor" stroke="none"/>',
    volume:
      '<path d="M4 9.5h3l4-3.2v11.4l-4-3.2H4z"/><path d="M15 9a4 4 0 0 1 0 6M17.6 6.4a7.6 7.6 0 0 1 0 11.2"/>',
    devices:
      '<rect x="3" y="5" width="13" height="9" rx="1.6"/><path d="M6 17h7"/><rect x="16" y="10" width="5" height="10" rx="1.4"/>',
    cast:
      '<path d="M3 17.6a3.4 3.4 0 0 1 3.4 3.4M3 13.6a7.4 7.4 0 0 1 7.4 7.4M3 9.6a11.4 11.4 0 0 1 11.4 11.4"/><path d="M3 7.4V5.6A1.6 1.6 0 0 1 4.6 4h14.8A1.6 1.6 0 0 1 21 5.6v12.8a1.6 1.6 0 0 1-1.6 1.6h-2.8"/>',
    phone: '<rect x="7" y="3" width="10" height="18" rx="2.2"/><path d="M10.5 18h3"/>',
    desktop:
      '<rect x="3" y="4" width="18" height="12" rx="1.8"/><path d="M8 20h8M12 16v4"/>',
  };

  let { name, size = 24 }: { name: string; size?: number } = $props();
</script>

<svg
  class="ic"
  width={size}
  height={size}
  viewBox="0 0 24 24"
  fill="none"
  stroke="currentColor"
  stroke-width="1.75"
  stroke-linecap="round"
  stroke-linejoin="round"
  aria-hidden="true"
>
  <!-- eslint-disable-next-line svelte/no-at-html-tags -->
  {@html ICONS[name] ?? ''}
</svg>
