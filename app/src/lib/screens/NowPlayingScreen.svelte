<script lang="ts">
  import { onDestroy, onMount, tick, untrack } from 'svelte';
  import { ReplayPlayer } from '../native/player';
  import type { PlayEvent, QueueState } from '../native/player';
  import type { Album, StructuredLyrics } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { player } from '../stores/player.svelte';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import { isDesktop } from '../desktop';
  import { settings } from '../stores/settings.svelte';
  import { downloads, downloadCover } from '../stores/downloads.svelte';
  import { songMenu } from '../stores/song-menu.svelte';
  import { devicesSheet } from '../stores/devices-sheet.svelte';
  import { castSheet } from '../stores/cast-sheet.svelte';
  import { playlistManager } from '../stores/playlist-manager.svelte';
  import { toast } from '../stores/toast.svelte';
  import { registerBack } from '../stores/back.svelte';
  import { songFromTrack } from '../play';
  import { longpress } from '../actions/longpress';
  import { coverArt } from '../api/art';
  import { clock, dateTimeLabel, START_WORDS } from '../format';
  import { DotMatrix } from '../dots/DotMatrix';
  import { levels } from '../dots/levels.svelte';
  import { setVolumePercent, volumePercent } from '../volume';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';
  import LyricsFullscreen from '../components/LyricsFullscreen.svelte';
  import { lyricsLeadMs } from '../lyrics-timing';

  type NowTab = 'info' | 'queue' | 'lyrics' | 'playback';

  const TABS: { id: NowTab; label: string }[] = [
    { id: 'info', label: 'Info' },
    { id: 'playback', label: 'Playback' },
    { id: 'lyrics', label: 'Lyrics' },
    { id: 'queue', label: 'Queue' },
  ];

  /** Desktop docked layout: render only the two right-side panels, in normal flow. */
  let { docked = false }: { docked?: boolean } = $props();

  const SLEEP_PRESETS = [5, 15, 30, 45, 60];
  const SPEED_CHIPS = [0.75, 1, 1.25, 1.5, 2];
  /** Desktop accent plate width: 380 px panels plus 12 px margins on each side. */
  const DESKTOP_PLATE = 404;
  const DESKTOP_RAMP = 80;
  const MOBILE_RAMP = 95;

  let now = $state(Date.now());
  let customSleep = $state(false);
  let customMinutes = $state(20);
  let speedDraft = $state(settings.s.playbackSpeed ?? 1);

  let canvas = $state<HTMLCanvasElement | null>(null);
  let matrix: DotMatrix | null = null;
  let panel = $state<HTMLDivElement | null>(null);
  let npBody = $state<HTMLDivElement | null>(null);
  let sheetOpen = $state(isDesktop);
  let tab = $state<NowTab>(docked ? 'queue' : 'info');
  let lyricsFullscreen = $state(false);
  let heroWantsLevels = false;

  let infoPlays = $state<PlayEvent[]>([]);
  let album = $state<Album | null>(null);
  let lyrics = $state<StructuredLyrics[]>([]);
  let lyricsLoading = $state(false);
  let loadedInfoFor = '';
  let loadedLyricsFor = '';
  let lastScrolled = -1;
  let dragMoved = false;

  /** EVENTS.md v2 lyricsMs: the Lyrics tab while the sheet is open, or the full-screen overlay. */
  const lyricsVisible = $derived(lyricsFullscreen || (sheetOpen && tab === 'lyrics'));
  let castVolumeTimer: ReturnType<typeof setTimeout> | null = null;

  $effect(() => {
    void ReplayPlayer.setLyricsVisible({ visible: lyricsVisible }).catch(() => undefined);
  });

  onDestroy(() => {
    void ReplayPlayer.setLyricsVisible({ visible: false }).catch(() => undefined);
    if (castVolumeTimer) clearTimeout(castVolumeTimer);
  });

  type QueueItem = QueueState['items'][number];
  type QueueKind = 'past' | 'current' | 'next';
  interface QueueRow {
    key: string;
    item: QueueItem;
    index: number;
    kind: QueueKind;
    label?: string;
    note?: string;
  }
  interface QueueDrag {
    pointerId: number;
    from: number;
    to: number;
    minTo: number;
    maxTo: number;
    rows: HTMLElement[];
    centers: number[];
    startY: number;
    startCenter: number;
    rowHeight: number;
    startScroll: number;
    lastY: number;
    autoDir: number;
    raf: number;
    handle: HTMLElement;
  }

  /** Queued reorder shown until the native queue event confirms it. */
  let optimisticQueue = $state<QueueState | null>(null);
  let movePending = $state(false);
  let queueDrag: QueueDrag | null = null;

  type ArtDir = 'next' | 'previous' | 'other';
  interface ArtLayer {
    key: string;
    url: string;
    leaving: boolean;
    entering: boolean;
    dir: ArtDir;
  }
  interface MetaLayer {
    key: string;
    title: string;
    artist: string;
    album: string;
    artistId?: string;
    albumId?: string;
    leaving: boolean;
  }

  let artLayers = $state<ArtLayer[]>([]);
  let metaLayers = $state<MetaLayer[]>([]);
  let artSeq = 0;
  let lastTrackId = '';
  let artCleanup: ReturnType<typeof setTimeout> | null = null;
  let metaCleanup: ReturnType<typeof setTimeout> | null = null;

  const current = $derived(player.state.current);
  const openPlay = $derived(player.currentPlay && player.currentPlay.end === null ? player.currentPlay : null);
  const duration = $derived(player.state.durationMs || current?.durationMs || 0);

  /** "FLAC · 24-bit / 96 kHz · 2,304 kbps", plus where it is converted or played from. */
  const quality = $derived.by((): { main: string; note: string } => {
    const track = current;
    if (!track) return { main: '—', note: '' };
    const fromFile = player.state.fromDownload;
    const transcoded = Boolean(track.transcoded) && !fromFile;
    const fileSuffix = (track.transcoded ? track.originalSuffix : track.suffix) ?? track.suffix;
    const fileKbps = track.transcoded ? track.originalBitrateKbps : track.bitrateKbps;
    const describe = (suffix?: string, kbps?: number, detail = true): string => {
      const parts: string[] = [];
      if (suffix) parts.push(suffix.toUpperCase());
      if (detail && track.bitDepth && track.sampleRate) {
        parts.push(`${track.bitDepth}-bit / ${+(track.sampleRate / 1000).toFixed(1)} kHz`);
      } else if (detail && track.sampleRate) {
        parts.push(`${+(track.sampleRate / 1000).toFixed(1)} kHz`);
      }
      if (kbps) parts.push(`${kbps.toLocaleString()} kbps`);
      return parts.join(' · ') || 'Unknown';
    };
    const cast = player.state.cast;
    if (cast?.active && cast.type === 'chromecast' && (fileSuffix ?? '').toLowerCase() !== 'mp3') {
      return { main: 'MP3 · 320 kbps', note: `Converted for ${cast.deviceName}` };
    }
    if (transcoded) {
      return {
        main: describe(track.suffix, track.bitrateKbps, false),
        note: `Converted by the server from ${describe(fileSuffix, fileKbps)}`,
      };
    }
    return {
      main: describe(fileSuffix, fileKbps),
      note: fromFile ? 'Downloaded file' : cast?.active ? `Original file on ${cast.deviceName}` : 'Original file, streaming',
    };
  });
  const position = $derived(player.state.positionMs);
  const sleep = $derived(
    player.state.sleep ?? { endsAtMs: null, finishSong: false, waitingForSongEnd: false },
  );
  const cast = $derived(player.state.cast);
  const sleepActive = $derived(sleep.waitingForSongEnd || sleep.endsAtMs !== null);
  const sleepRemainingMs = $derived(sleep.endsAtMs ? Math.max(0, sleep.endsAtMs - now) : 0);
  const appliedSpeed = $derived(player.state.speed || settings.s.playbackSpeed || 1);
  const crossfade = $derived(settings.s.crossfadeSeconds ?? 0);
  const gapless = $derived(crossfade <= 0);
  const coverUrl = $derived(
    (isDesktop && current ? downloadCover(downloads.byId(current.id)) : '') ||
      current?.coverUrl ||
      coverArt(current?.albumId ?? current?.id, 800),
  );
  const dotCount = 32;
  const litDots = $derived(duration ? Math.round((position / duration) * dotCount) : 0);
  const volume = $derived(volumePercent());

  const activeLyrics = $derived(lyrics.find((entry) => entry.synced) ?? lyrics[0] ?? null);
  const activeLine = $derived.by(() => {
    const entry = activeLyrics;
    if (!entry || !entry.synced) return -1;
    const offset = entry.offset ?? 0;
    const t = player.state.positionMs + offset + lyricsLeadMs();
    let found = -1;
    entry.line.forEach((line, index) => {
      if (line.start !== undefined && line.start <= t) found = index;
    });
    return found;
  });

  const albumPlays = $derived.by(() => {
    const c = current;
    if (!c) return [] as PlayEvent[];
    return infoPlays.filter(
      (play) => play.track.album === c.album && play.track.artist === c.artist,
    );
  });
  const trackPlays = $derived.by(() => {
    const c = current;
    if (!c) return [] as PlayEvent[];
    return albumPlays.filter((play) => play.track.navidromeId === c.id);
  });
  const firstPlayed = $derived.by(() => {
    if (!albumPlays.length) return null;
    return albumPlays.reduce((min, play) => (play.start < min ? play.start : min), albumPlays[0].start);
  });
  const lastPlayed = $derived.by(() => {
    if (!albumPlays.length) return null;
    return albumPlays.reduce((max, play) => (play.start > max ? play.start : max), albumPlays[0].start);
  });

  const queueView = $derived(optimisticQueue ?? player.queue);
  const queueIndex = $derived(player.queue.index);
  const hasNext = $derived(queueView.index < queueView.items.length - 1);
  const queueRows = $derived.by((): QueueRow[] => {
    const queue = queueView;
    const rows: QueueRow[] = [];
    const pastCount = queue.index > 0 ? queue.index : 0;
    const nextCount = queue.items.length - Math.max(0, queue.index + 1);
    queue.items.forEach((item, index) => {
      const kind: QueueKind = index < queue.index ? 'past' : index === queue.index ? 'current' : 'next';
      const row: QueueRow = { key: `${item.id}:${index}`, item, index, kind };
      if (kind === 'past' && index === 0) {
        row.label = 'Previously played';
        row.note = `${pastCount} ${pastCount === 1 ? 'track' : 'tracks'}`;
      }
      if (kind === 'next' && index === queue.index + 1) {
        row.label = 'Up next';
        row.note = `${nextCount} ${nextCount === 1 ? 'track' : 'tracks'}`;
      }
      rows.push(row);
    });
    return rows;
  });

  onMount(() => {
    if (!docked) levels.init();
    // The desktop player bar can request Lyrics or Queue before this overlay exists.
    const requested = ui.takeNowTab();
    if (requested) {
      tab = requested;
      if (isDesktop) sheetOpen = true;
    }
    const nowTimer = setInterval(() => (now = Date.now()), 500);
    if (canvas) {
      matrix = new DotMatrix({
        canvas,
        spacing: 10,
        motion: settings.s.backgroundMotion,
        follow: settings.s.dotsFollow,
        // Beat waves start at the cover. Canvas and cover share the sliding sheet, so the
        // relative position is right even mid-animation.
        origin: () => {
          const art = canvas?.parentElement?.querySelector('.now-art');
          if (!art) return null;
          const r = art.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        },
        // The cover is an opaque box on top of the dots: skip the dots it hides. Not while the
        // cover is faded out (e.g. lyrics view), where the dots behind it are visible.
        occluder: () => {
          const art = canvas?.parentElement?.querySelector<HTMLElement>('.now-art');
          if (!art || art.offsetParent === null) return null;
          const style = getComputedStyle(art);
          if (style.visibility === 'hidden' || Number(style.opacity) < 0.99) return null;
          return art.getBoundingClientRect();
        },
        // Halftone blend into the accent plate: at the bottom behind the phone's floating panel,
        // or along the right edge behind the desktop's stacked panels.
        ramp: isDesktop
          ? {
              side: 'right',
              size: DESKTOP_RAMP,
              inset: DESKTOP_PLATE,
              color: () => getComputedStyle(document.documentElement).getPropertyValue('--tint-1').trim(),
            }
          : {
              side: 'bottom',
              size: MOBILE_RAMP,
              color: () => getComputedStyle(document.documentElement).getPropertyValue('--tint-1').trim(),
            },
        // Desktop: map the cover onto a square 2.2× the cover size, centred on it, so the dotted
        // art behind and around the cover is the same image at the same place. Mobile keeps the
        // cover stretched over the whole canvas.
        coverMap: isDesktop
          ? () => {
              const art = canvas?.parentElement?.querySelector('.now-art');
              if (!art) return null;
              const r = art.getBoundingClientRect();
              return { x: r.left + r.width / 2, y: r.top + r.height / 2, size: r.width * 2.2 };
            }
          : undefined,
        onVisibility: (visible) => {
          heroWantsLevels = visible;
          if (visible) levels.request();
          else levels.release();
        },
      });
      matrix.setPlaying(player.state.playing && !player.state.cast?.active);
    }
    void loadInfo();
    void ReplayPlayer.getQueue()
      .then((queue: QueueState) => {
        player.queue = queue;
      })
      .catch(() => undefined);
    return () => {
      clearInterval(nowTimer);
      matrix?.destroy();
      matrix = null;
      if (heroWantsLevels) levels.release();
      heroWantsLevels = false;
      if (artCleanup) clearTimeout(artCleanup);
      if (metaCleanup) clearTimeout(metaCleanup);
      gripCleanup();
    };
  });

  $effect(() => {
    if (!matrix) return;
    if (coverUrl) void matrix.setCover(coverUrl, current?.albumId ?? current?.id ?? 'now');
  });

  $effect(() => {
    matrix?.setMotion(settings.s.backgroundMotion);
  });

  $effect(() => {
    matrix?.setFollow(settings.s.dotsFollow);
  });

  // Cover and title crossfade on every track change; direction comes from the action that made
  // the change (next = slide left, previous = slide right, automatic = scale + fade).
  $effect(() => {
    const track = current;
    if (!track) {
      lastTrackId = '';
      artLayers = [];
      metaLayers = [];
      return;
    }
    const url = coverUrl;
    if (track.id === lastTrackId) {
      const at = untrack(() => artLayers.findIndex((layer) => !layer.leaving));
      if (at >= 0 && untrack(() => artLayers[at]?.url) !== url) {
        artLayers = artLayers.map((layer, index) => (index === at ? { ...layer, url } : layer));
      }
      return;
    }
    const initial = !lastTrackId;
    const dir: ArtDir = initial ? 'other' : player.takeDirection();
    const oldArt = untrack(() => artLayers).map((layer) => ({
      ...layer,
      leaving: true,
      entering: false,
      dir,
    }));
    const oldMeta = untrack(() => metaLayers).map((layer) => ({ ...layer, leaving: true }));
    artSeq += 1;
    const key = `${track.id}:${artSeq}`;
    artLayers = [
      ...oldArt,
      { key, url, leaving: false, entering: !initial, dir },
    ];
    metaLayers = [
      ...oldMeta,
      {
        key,
        title: track.title,
        artist: track.artist ?? '',
        album: track.album ?? '',
        artistId: track.artistId,
        albumId: track.albumId,
        leaving: false,
      },
    ];
    lastTrackId = track.id;
    if (artCleanup) clearTimeout(artCleanup);
    artCleanup = setTimeout(() => {
      artLayers = artLayers.filter((layer) => !layer.leaving);
    }, 400);
    if (metaCleanup) clearTimeout(metaCleanup);
    metaCleanup = setTimeout(() => {
      metaLayers = metaLayers.filter((layer) => !layer.leaving);
    }, 400);
  });

  // The Android back button collapses the expanded details panel before the screen closes.
  $effect(() => {
    if (docked || !sheetOpen) return;
    return registerBack(() => {
      setSheet(false);
      return true;
    });
  });

  $effect(() => {
    matrix?.setPlaying(player.state.playing && !player.state.cast?.active);
  });

  $effect(() => {
    const frame = levels.levels;
    matrix?.setLevels(frame);
  });

  $effect(() => {
    const track = current;
    if (!track) return;
    if (track.id !== loadedInfoFor) {
      loadedInfoFor = track.id;
      void loadInfo();
    }
    if (track.id !== loadedLyricsFor) {
      loadedLyricsFor = track.id;
      void loadLyrics(track.id);
    }
  });

  // Word lyrics come from Replay: connecting it (server + token) reloads the open song's lyrics
  // instead of keeping the line-synced copy until the next song.
  let replayKey = `${settings.s.replayServer}|${settings.s.replayToken}`;
  $effect(() => {
    const key = `${settings.s.replayServer}|${settings.s.replayToken}`;
    if (key === replayKey) return;
    replayKey = key;
    const id = untrack(() => current?.id);
    if (!id) return;
    const timer = setTimeout(() => {
      if (current?.id === id) void loadLyrics(id);
    }, 600);
    return () => clearTimeout(timer);
  });

  $effect(() => {
    const line = activeLine;
    if (!sheetOpen || tab !== 'lyrics' || line === lastScrolled) return;
    const first = lastScrolled === -1;
    lastScrolled = line;
    if (line < 0) return;
    void tick().then(() => {
      const box = npBody;
      if (!box) return;
      const el = box.querySelector<HTMLElement>(`[data-line="${line}"]`);
      if (!el) return;
      // Measure against the scroll box itself: offsetTop is relative to the nearest positioned
      // ancestor (the whole sheet), which overshot toward the bottom on the phone.
      const top =
        box.scrollTop +
        (el.getBoundingClientRect().top - box.getBoundingClientRect().top) -
        box.clientHeight / 2 +
        el.clientHeight / 2;
      box.scrollTo({ top: Math.max(0, top), behavior: first ? 'auto' : 'smooth' });
    });
  });

  // A fresh native queue confirms (or replaces) the optimistic reorder.
  $effect(() => {
    void player.queue;
    if (!untrack(() => movePending)) return;
    movePending = false;
    optimisticQueue = null;
  });

  // The current row opens at the top of the queue list; history stays one scroll away.
  $effect(() => {
    const index = queueIndex;
    if (!sheetOpen || tab !== 'queue' || index < 0) return;
    void tick().then(() => {
      if (sheetOpen && tab === 'queue') scrollQueueToCurrent();
    });
  });

  async function loadInfo(): Promise<void> {
    const track = current;
    if (!track) return;
    album = null;
    try {
      const res = await ReplayPlayer.getPlays({ limit: 500 });
      infoPlays = res.plays ?? [];
    } catch {
      infoPlays = [];
    }
    if (track.albumId) {
      try {
        album = await auth.require().getAlbum(track.albumId);
      } catch {
        album = null;
      }
    }
  }

  /** Word-synced lyrics generated on the Replay server (tools/wordsync), when there are any. */
  async function loadWordLyrics(trackId: string): Promise<StructuredLyrics | null> {
    try {
      const { lyrics: raw } = await ReplayPlayer.getWordLyrics({ songId: trackId });
      if (!raw) return null;
      const doc = raw as {
        lines?: { start: number; text: string; words?: { text: string; start: number; end?: number }[] }[];
      };
      const lines = (doc.lines ?? []).filter((line) => line.text);
      if (!lines.length) return null;
      return {
        synced: true,
        wordSynced: lines.every((line) => line.words?.length),
        line: lines.map((line) => ({ start: line.start, value: line.text, words: line.words })),
      };
    } catch {
      return null;
    }
  }

  async function loadLyrics(trackId: string): Promise<void> {
    lyricsLoading = true;
    lyrics = [];
    lastScrolled = -1;
    try {
      const client = auth.client;
      const [fromServer, words] = await Promise.all([
        client ? client.getLyricsBySongId(trackId).catch(() => []) : Promise.resolve([]),
        loadWordLyrics(trackId),
      ]);
      if (current?.id !== trackId) return;
      lyrics = words ? [words, ...fromServer] : fromServer;
    } catch {
      lyrics = [];
    } finally {
      lyricsLoading = false;
    }
  }

  function setSheet(open: boolean, fromDrag = false): void {
    if (open && !sheetOpen) {
      // The queue is what people open this panel for most often; Info and Lyrics stay one tap away.
      tab = 'queue';
      lastScrolled = -1;
      queueRefresh();
    }
    sheetOpen = open;
    const el = panel;
    if (!el) return;
    // A tap eases in and out (CSS). After a drag the panel is already moving, so it continues with
    // an ease-out instead of starting again from a standstill.
    el.style.transition = fromDrag
      ? 'transform 300ms cubic-bezier(.2, .8, .25, 1), clip-path 300ms cubic-bezier(.2, .8, .25, 1)'
      : '';
    if (fromDrag) {
      window.setTimeout(() => {
        if (!el.classList.contains('dragging')) el.style.transition = '';
      }, 320);
    }
    el.style.transform = '';
    el.style.clipPath = '';
    el.classList.toggle('sheet-open', open);
    if (!open) {
      if (document.activeElement && el.contains(document.activeElement)) {
        el.querySelector<HTMLElement>('.np-handle')?.focus({ preventScroll: true });
      }
    }
  }

  function handlePointerDown(event: PointerEvent): void {
    const el = panel;
    if (!el || !event.currentTarget) return;
    event.preventDefault();
    const maxOffset = Math.max(0, el.offsetHeight - 300);
    const startOffset = sheetOpen ? 0 : maxOffset;
    const startY = event.clientY;
    const startX = event.clientX;
    const startT = performance.now();
    let dy = 0;
    dragMoved = false;
    el.classList.add('dragging');
    el.style.transition = 'none';
    // The preview while dragging shows the tab the sheet will open on.
    if (!sheetOpen) tab = 'queue';

    const move = (ev: PointerEvent): void => {
      dy = ev.clientY - startY;
      const dx = ev.clientX - startX;
      if (Math.hypot(dx, dy) > 4) dragMoved = true;
      if (!sheetOpen) el.classList.toggle('preview-sheet', dy < -12);
      const offset = Math.max(0, Math.min(maxOffset, startOffset + dy));
      el.style.transform = `translateY(${offset}px)`;
      el.style.clipPath = `inset(0 0 ${offset}px 0 round 24px)`;
    };
    const up = (): void => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
      el.classList.remove('dragging');
      el.classList.remove('preview-sheet');
      el.style.transform = '';
      el.style.clipPath = '';
      if (!dragMoved) {
        el.style.transition = '';
        setSheet(!sheetOpen);
        return;
      }
      const dt = Math.max(1, performance.now() - startT);
      const vy = dy / dt;
      const offset = Math.max(0, Math.min(maxOffset, startOffset + dy));
      let open: boolean;
      if (sheetOpen) open = !(dy > 90 || vy > 0.45);
      else open = offset < maxOffset * 0.65 || vy < -0.45;
      setSheet(open, true);
    };
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }

  function seekPointerDown(event: PointerEvent): void {
    const el = event.currentTarget as HTMLElement;
    event.preventDefault();
    const rect = el.getBoundingClientRect();
    const target = (clientX: number): number => {
      const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
      return ratio * duration;
    };
    const seek = (positionMs: number): void => {
      void ReplayPlayer.seekTo({ positionMs: Math.round(positionMs) }).catch((err) =>
        toast.error(friendlyError(err)),
      );
    };
    const move = (ev: PointerEvent): void => {
      seek(target(ev.clientX));
    };
    const up = (): void => {
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', up);
      document.removeEventListener('pointercancel', up);
    };
    seek(target(event.clientX));
    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', up);
    document.addEventListener('pointercancel', up);
  }

  function seekKey(event: KeyboardEvent): void {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    let next = position;
    if (event.key === 'Home') next = 0;
    else if (event.key === 'End') next = duration;
    else next = position + (event.key === 'ArrowRight' ? 5000 : -5000);
    void ReplayPlayer.seekTo({
      positionMs: Math.round(Math.max(0, Math.min(duration, next))),
    }).catch((err) => toast.error(friendlyError(err)));
  }

  function setVolume(event: Event): void {
    setVolumePercent(Number((event.currentTarget as HTMLInputElement).value));
  }

  function setCastVolume(event: Event): void {
    const volume = Number((event.currentTarget as HTMLInputElement).value);
    if (castVolumeTimer) clearTimeout(castVolumeTimer);
    castVolumeTimer = setTimeout(() => {
      castVolumeTimer = null;
      void ReplayPlayer.setCastVolume({ volume }).catch((err) =>
        toast.error(friendlyError(err)),
      );
    }, 120);
  }

  async function cycleRepeat(): Promise<void> {
    const next = player.state.repeat === 'off' ? 'all' : player.state.repeat === 'all' ? 'one' : 'off';
    try {
      await ReplayPlayer.setRepeat({ mode: next });
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  function close(): void {
    ui.closeNow();
  }

  function escape(event: KeyboardEvent): void {
    if (docked || event.key !== 'Escape') return;
    // The full-screen lyrics overlay listens for Escape itself and closes first.
    if (lyricsFullscreen) return;
    // On desktop the details panel is a permanent column, so Escape always leaves the view;
    // an open action sheet closes first (its own handler).
    if (isDesktop) {
      if (songMenu.song || playlistManager.song) return;
      ui.closeNow();
      return;
    }
    if (sheetOpen) setSheet(false);
    else ui.closeNow();
  }

  function queueRefresh(): void {
    void ReplayPlayer.getQueue()
      .then((queue) => {
        player.queue = queue;
      })
      .catch(() => undefined);
  }

  function setNowTab(next: NowTab): void {
    tab = next;
    if (next === 'queue') queueRefresh();
    if (next === 'lyrics') {
      lastScrolled = -1;
      // Tabs share one scroll box; start lyrics at the top, not where the queue left it.
      if (npBody) npBody.scrollTop = 0;
    }
  }

  async function startSleep(minutes: number): Promise<void> {
    customSleep = false;
    await act(() =>
      ReplayPlayer.setSleepTimer({ minutes, finishSong: settings.s.sleepFinishSong }),
    );
  }

  async function startCustomSleep(): Promise<void> {
    const minutes = Math.round(Math.max(1, Math.min(180, customMinutes || 1)));
    customMinutes = minutes;
    await startSleep(minutes);
  }

  async function extendSleep(): Promise<void> {
    await act(() => ReplayPlayer.extendSleepTimer({ minutes: 5 }));
  }

  async function cancelSleep(): Promise<void> {
    await act(() => ReplayPlayer.cancelSleepTimer());
  }

  function toggleFinishSong(): void {
    void settings.patch({ sleepFinishSong: !settings.s.sleepFinishSong });
  }

  async function setSpeed(value: number): Promise<void> {
    const speed = Math.max(0.5, Math.min(2, Math.round(value * 100) / 100));
    speedDraft = speed;
    await settings.patch({ playbackSpeed: speed });
    await act(() => ReplayPlayer.setSpeed({ speed }));
  }

  function speedInput(event: Event): void {
    speedDraft = Number((event.currentTarget as HTMLInputElement).value);
  }

  function speedCommit(event: Event): void {
    void setSpeed(Number((event.currentTarget as HTMLInputElement).value));
  }

  function setCrossfade(value: number): void {
    const seconds = Math.max(0, Math.min(12, Math.round(value)));
    void settings.patch({ crossfadeSeconds: seconds });
  }

  function toggleGapless(): void {
    // Gapless and crossfade are mutually exclusive: gapless means crossfade 0.
    void settings.patch({ crossfadeSeconds: gapless ? 4 : 0 });
  }

  function toggleSkipAlbums(): void {
    void settings.patch({ crossfadeSkipAlbums: !settings.s.crossfadeSkipAlbums });
  }

  function scrollQueueToCurrent(): void {
    const box = npBody;
    if (!box) return;
    const row = box.querySelector<HTMLElement>('[data-queue-current]');
    if (!row) return;
    const boxRect = box.getBoundingClientRect();
    const rowRect = row.getBoundingClientRect();
    box.scrollTop = Math.max(0, box.scrollTop + (rowRect.top - boxRect.top));
  }

  function gripDown(event: PointerEvent): void {
    const box = npBody;
    const handle = event.currentTarget as HTMLElement | null;
    const queue = queueView;
    if (!box || !handle || queueDrag || event.button !== 0 || !event.isPrimary) return;
    const row = handle.closest<HTMLElement>('.q-row');
    if (!row) return;
    const rows = Array.from(box.querySelectorAll<HTMLElement>('.q-row'));
    const from = rows.indexOf(row);
    if (from < 0 || from === queue.index) return;
    event.preventDefault();
    event.stopPropagation();

    const rect = row.getBoundingClientRect();
    const centers = rows.map((el) => {
      const elRect = el.getBoundingClientRect();
      return elRect.top + elRect.height / 2;
    });
    queueDrag = {
      pointerId: event.pointerId,
      from,
      to: from,
      // Rows can cross the current song: history ↔ up next.
      minTo: 0,
      maxTo: rows.length - 1,
      rows,
      centers,
      startY: event.clientY,
      startCenter: rect.top + rect.height / 2,
      rowHeight: rect.height,
      startScroll: box.scrollTop,
      lastY: event.clientY,
      autoDir: 0,
      raf: 0,
      handle,
    };

    try {
      handle.setPointerCapture(event.pointerId);
    } catch {
      // Pointer capture is best effort.
    }
    row.classList.add('q-dragging');
    row.style.transition = 'none';
    box.classList.add('q-reordering');
    try {
      navigator.vibrate?.(10);
    } catch {
      // vibration is best effort
    }
    gripLayout();
    document.addEventListener('pointermove', gripMove);
    document.addEventListener('pointerup', gripUp);
    document.addEventListener('pointercancel', gripCancel);
  }

  function gripMove(event: PointerEvent): void {
    const drag = queueDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    drag.lastY = event.clientY;
    gripAutoScroll(event.clientY);
    gripLayout();
  }

  function gripLayout(): void {
    const drag = queueDrag;
    const box = npBody;
    if (!drag || !box) return;
    const scrollDelta = box.scrollTop - drag.startScroll;
    const offset = drag.lastY - drag.startY + scrollDelta;
    const center = drag.startCenter + offset;
    let to = drag.from;
    if (offset > 0) {
      for (let i = drag.from + 1; i < drag.rows.length; i += 1) {
        if (center > drag.centers[i]) to = i;
      }
    } else if (offset < 0) {
      for (let i = drag.from - 1; i >= 0; i -= 1) {
        if (center < drag.centers[i]) to = i;
      }
    }
    to = Math.max(drag.minTo, Math.min(drag.maxTo, to));
    drag.to = to;
    drag.rows.forEach((el, i) => {
      if (i === drag.from) {
        el.style.transform = `translateY(${offset}px) scale(1.02)`;
        return;
      }
      let shift = 0;
      if (drag.from < to && i > drag.from && i <= to) shift = -drag.rowHeight;
      else if (drag.from > to && i < drag.from && i >= to) shift = drag.rowHeight;
      el.style.transform = shift ? `translateY(${shift}px)` : '';
    });
  }

  function gripAutoScroll(clientY: number): void {
    const drag = queueDrag;
    const box = npBody;
    if (!drag || !box) return;
    const rect = box.getBoundingClientRect();
    const dir = clientY < rect.top + 48 ? -1 : clientY > rect.bottom - 48 ? 1 : 0;
    drag.autoDir = dir;
    if (!dir) {
      if (drag.raf) cancelAnimationFrame(drag.raf);
      drag.raf = 0;
      return;
    }
    if (!drag.raf) drag.raf = requestAnimationFrame(gripAutoScrollStep);
  }

  function gripAutoScrollStep(): void {
    const drag = queueDrag;
    const box = npBody;
    if (!drag || !box) return;
    drag.raf = 0;
    if (!drag.autoDir) return;
    const before = box.scrollTop;
    box.scrollTop = before + drag.autoDir * 10;
    if (box.scrollTop === before) return;
    gripLayout();
    drag.raf = requestAnimationFrame(gripAutoScrollStep);
  }

  function gripUp(event: PointerEvent): void {
    const drag = queueDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    const from = drag.from;
    const to = drag.to;
    gripCleanup();
    if (from === to) return;

    const view = queueView;
    const items = view.items.slice();
    const [moved] = items.splice(from, 1);
    if (!moved) return;
    items.splice(to, 0, moved);
    // Show the drop immediately; the queue event from native replaces this order.
    // Crossing the current song shifts its index by one.
    let index = view.index;
    if (from < index && to >= index) index -= 1;
    else if (from > index && to <= index) index += 1;
    optimisticQueue = { items, index };
    movePending = true;
    void act(async () => {
      try {
        await ReplayPlayer.move({ from, to });
      } catch (err) {
        movePending = false;
        optimisticQueue = null;
        throw err;
      }
    });
  }

  function gripCancel(event: PointerEvent): void {
    const drag = queueDrag;
    if (!drag || event.pointerId !== drag.pointerId) return;
    gripCleanup();
  }

  function gripCleanup(): void {
    const drag = queueDrag;
    if (!drag) return;
    if (drag.raf) cancelAnimationFrame(drag.raf);
    document.removeEventListener('pointermove', gripMove);
    document.removeEventListener('pointerup', gripUp);
    document.removeEventListener('pointercancel', gripCancel);
    try {
      drag.handle.releasePointerCapture(drag.pointerId);
    } catch {
      // Already released.
    }
    drag.rows.forEach((el) => {
      el.style.transform = '';
      el.style.transition = '';
      el.classList.remove('q-dragging');
    });
    npBody?.classList.remove('q-reordering');
    queueDrag = null;
  }

  async function act(action: () => Promise<void>): Promise<void> {
    try {
      await action();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }
</script>

<svelte:window onkeydown={escape} />

{#snippet npSleepPill()}
  <span
    class="np-sleep"
    class:waiting={sleep.waitingForSongEnd}
    aria-label={sleep.waitingForSongEnd
      ? 'Sleep timer: stops after this song'
      : `Sleep timer: ${clock(sleepRemainingMs)} left`}
  >
    <Icon name="moon" size={12} />
    {sleep.waitingForSongEnd ? 'after song' : clock(sleepRemainingMs)}
  </span>
{/snippet}

{#snippet castBar()}
  {#if cast?.active}
            <div class="np-cast">
              <button class="np-cast-target" onclick={() => castSheet.show()}>
                <Icon name="cast" size={13} />
                <span>Playing on {cast?.deviceName}</span>
              </button>
              <span class="np-cast-volume">
                <Icon name="volume" size={15} />
                <input
                  class="range"
                  type="range"
                  min="0"
                  max="100"
                  step="1"
                  value={cast?.volume ?? 100}
                  aria-label="Cast volume"
                  oninput={setCastVolume}
                />
              </span>
            </div>
  {/if}
{/snippet}

{#snippet panels()}
          <div class="np-controls">
          <div class="np-headline">
            <span class="eyebrow np-track-line">
              Track {Math.max(1, player.state.index + 1)} of {player.queue.items.length || 1}
              {#if !isDesktop && sleepActive}
                {@render npSleepPill()}
              {/if}
            </span>
            <span class="eyebrow">{album?.year ?? new Date().getFullYear()}</span>
          </div>
          <div class="np-meta">
            {#each metaLayers as layer (layer.key)}
              <div class="np-meta-layer" class:np-meta-leaving={layer.leaving} class:np-meta-current={!layer.leaving} aria-hidden={layer.leaving || undefined}>
                <h2 class="np-title">{layer.title}</h2>
                <p class="np-artist">
                  {#if layer.artistId}
                    <button class="np-link" onclick={() => ui.openArtist(layer.artistId ?? '')}>{layer.artist}</button>
                  {:else}{layer.artist}{/if}
                  {#if layer.album}
                    ·
                    {#if layer.albumId}
                      <button class="np-link" onclick={() => ui.openAlbum(layer.albumId ?? '')}>{layer.album}</button>
                    {:else}{layer.album}{/if}
                  {/if}
                </p>
              </div>
            {/each}
          </div>

          {#if isDesktop}{@render castBar()}{/if}

          <div class="np-progress">
            <div
              class="seek"
              role="slider"
              tabindex="0"
              aria-label="Seek"
              aria-valuemin="0"
              aria-valuemax={duration}
              aria-valuenow={Math.round(position)}
              aria-valuetext={`${clock(position)} of ${clock(duration)}`}
              onpointerdown={seekPointerDown}
              onkeydown={seekKey}
            >
              <span class="pdotbar" aria-hidden="true">
                {#each Array(dotCount) as _, i (i)}
                  <span class="pdot" class:on={i < litDots}></span>
                {/each}
              </span>
            </div>
            <div class="seek-times"><span>{clock(position)}</span><span>{clock(duration)}</span></div>
          </div>

          <div class="now-controls">
            <button class="iconbtn ctrl" class:on={player.state.shuffle} aria-pressed={player.state.shuffle} aria-label="Shuffle" onclick={() => act(() => ReplayPlayer.setShuffle({ enabled: !player.state.shuffle }))}>
              <Icon name="shuffle" size={22} />
            </button>
            <button class="iconbtn ctrl" aria-label="Previous track" onclick={() => act(() => player.previous())}>
              <Icon name="prev" size={24} />
            </button>
            <button class="playbtn" aria-label={player.state.playing ? 'Pause' : 'Play'} onclick={() => act(() => ReplayPlayer.toggle())}>
              <Icon name={player.state.playing ? 'pause' : 'play'} size={26} />
            </button>
            <button class="iconbtn ctrl" aria-label="Next track" onclick={() => act(() => player.next())}>
              <Icon name="next" size={24} />
            </button>
            <button class="iconbtn ctrl" class:on={player.state.repeat !== 'off'} aria-pressed={player.state.repeat !== 'off'} aria-label={`Repeat: ${player.state.repeat}`} onclick={cycleRepeat}>
              <Icon name="repeat" size={22} />
              {#if player.state.repeat === 'one'}<span class="repeat-one">1</span>{/if}
            </button>
          </div>

          {#if isDesktop}
            <div class="np-desk-foot">
              <span class="np-volume">
                <Icon name="volume" size={16} />
                <input
                  class="range np-volume-range"
                  type="range"
                  min="0"
                  max="100"
                  step="1"
                  value={volume}
                  aria-label="Volume"
                  oninput={setVolume}
                />
              </span>
              {#if sleepActive}{@render npSleepPill()}{/if}
            </div>
          {/if}
          </div>

          <div class="np-details">
          <div class="np-sheet" id="np-sheet" aria-hidden={!sheetOpen}>
            <div class="np-tabs" role="tablist" aria-label="Now playing details">
              {#each TABS as entry (entry.id)}
                <button
                  class="np-tab"
                  class:on={tab === entry.id}
                  role="tab"
                  aria-selected={tab === entry.id}
                  onclick={() => setNowTab(entry.id)}
                >
                  {entry.label}
                </button>
              {/each}
            </div>
            <div class="np-body" bind:this={npBody} role="tabpanel">
              {#if tab === 'info'}
                <dl class="fields">
                  <div><dt>Album</dt><dd>{current.album || '—'}</dd></div>
                  <div><dt>Year</dt><dd>{album?.year ?? '—'}</dd></div>
                  <div class="field-wide">
                    <dt>Quality</dt>
                    <dd>{quality.main}{#if quality.note}<span class="field-note">{quality.note}</span>{/if}</dd>
                  </div>
                  <div><dt>Length</dt><dd>{clock(duration)}</dd></div>
                  <div>
                    <dt>Your plays</dt>
                    <dd>{albumPlays.length} album {albumPlays.length === 1 ? 'play' : 'plays'} · {trackPlays.length} on this track</dd>
                  </div>
                  <div><dt>First played</dt><dd>{firstPlayed ? dateTimeLabel(firstPlayed) : '—'}</dd></div>
                  <div><dt>Last played</dt><dd>{lastPlayed ? dateTimeLabel(lastPlayed) : '—'}</dd></div>
                  <div><dt>This play started</dt><dd>{openPlay ? dateTimeLabel(openPlay.start) : '—'}</dd></div>
                  <div><dt>Listened</dt><dd>{openPlay ? `${clock(openPlay.msPlayed)} / ${clock(openPlay.track.durationMs)}` : '—'}</dd></div>
                  <div><dt>Start reason</dt><dd><code>{openPlay?.reasonStart ?? '—'}</code></dd></div>
                  <div><dt>Seeks</dt><dd>{openPlay?.seeks ?? 0}</dd></div>
                  <div><dt>Type</dt><dd>{openPlay ? (openPlay.msPlayed >= 30000 ? 'stream' : 'short') : '—'}</dd></div>
                  <div><dt>Record</dt><dd><code>{openPlay?.id ?? '—'}</code></dd></div>
                </dl>
                <p class="info-foot">
                  {openPlay ? `${START_WORDS[openPlay.reasonStart] ?? 'opened'} → ${player.state.playing ? 'playing' : 'paused'}` : 'No play record open'}.
                  The record closes to <code>fwdbtn</code>, <code>backbtn</code> or <code>trackdone</code>.
                </p>
              {:else if tab === 'queue'}
                {#if queueRows.length}
                  {#each queueRows as row (row.key)}
                    {#if row.label}
                      <div class="chart-head q-section">
                        <span class="h2">{row.label}</span>
                        <span class="chart-note">{row.note}</span>
                      </div>
                    {/if}
                    <div
                      class="q-row"
                      class:q-past={row.kind === 'past'}
                      class:q-current={row.kind === 'current'}
                      data-queue-current={row.kind === 'current' ? '' : undefined}
                    >
                      <button
                        class="q-main"
                        aria-label={`Play ${row.item.title}`}
                        use:longpress={{
                          onLongPress: (_source, point) =>
                            songMenu.open(songFromTrack(row.item), point),
                        }}
                        onclick={() => act(() => player.skipTo(row.index))}
                      >
                        <Cover url={row.item.coverUrl ?? coverArt(row.item.albumId ?? row.item.id, 120)} alt="" className="s40" />
                        <span class="lmain">
                          <span class="lname">{row.item.title}</span>
                          <span class="lsub">{row.item.artist}</span>
                          {#if row.kind === 'current'}<span class="q-now">Now playing</span>{/if}
                        </span>
                        <span class="lval">{clock(row.item.durationMs)}</span>
                      </button>
                      {#if row.kind !== 'current'}
                        <div class="q-tools">
                          <button aria-label={`Remove ${row.item.title} from the queue`} onclick={() => act(() => ReplayPlayer.removeAt({ index: row.index }))}>
                            <Icon name="x" size={16} />
                          </button>
                          <button
                            class="q-grip"
                            aria-label={`Reorder ${row.item.title}`}
                            onpointerdown={gripDown}
                          >
                            <Icon name="grip" size={18} />
                          </button>
                        </div>
                      {/if}
                    </div>
                  {/each}
                  {#if !hasNext}
                    <div class="sheet-empty">
                      <Icon name="log" size={24} />
                      <p>Nothing left in the queue. Next will wrap to the top.</p>
                    </div>
                  {/if}
                {:else}
                  <div class="sheet-empty">
                    <Icon name="log" size={24} />
                    <p>Nothing left in the queue. Next will wrap to the top.</p>
                  </div>
                {/if}
              {:else if tab === 'playback'}
                <div class="pb" data-speed={appliedSpeed.toFixed(2)}>
                  <section class="settings-card">
                    <h2 class="h2">Sleep timer</h2>
                    {#if sleepActive}
                      <div class="setting-row">
                        <span class="setting-name">
                          {sleep.waitingForSongEnd ? 'Stops after this song' : 'Stops in'}
                        </span>
                        <span class="setting-value sleep-count">
                          {sleep.waitingForSongEnd ? 'After this song' : clock(sleepRemainingMs)}
                        </span>
                      </div>
                      <div class="pb-actions">
                        <button class="chip" onclick={() => void extendSleep()}>+5 min</button>
                        <button class="chip on" onclick={() => void cancelSleep()}>Cancel</button>
                      </div>
                    {:else}
                      <div class="chips wrap pb-chips">
                        <button class="chip on" onclick={() => void cancelSleep()}>Off</button>
                        {#each SLEEP_PRESETS as minutes (minutes)}
                          <button class="chip" onclick={() => void startSleep(minutes)}>
                            {minutes} min
                          </button>
                        {/each}
                        <button class="chip" class:on={customSleep} onclick={() => (customSleep = !customSleep)}>
                          Custom
                        </button>
                      </div>
                      {#if customSleep}
                        <div class="setting-row pb-custom">
                          <label class="setting-name" for="sleep-custom">Minutes</label>
                          <span class="setting-inline">
                            <input
                              id="sleep-custom"
                              class="input slim tiny"
                              type="number"
                              min="1"
                              max="180"
                              bind:value={customMinutes}
                            />
                            <button class="text-btn accent" onclick={() => void startCustomSleep()}>
                              Start
                            </button>
                          </span>
                        </div>
                      {/if}
                    {/if}
                    <div class="setting-row">
                      <label class="setting-name" for="sleep-finish">Finish the current song</label>
                      <button
                        id="sleep-finish"
                        class="switch"
                        class:on={settings.s.sleepFinishSong}
                        role="switch"
                        aria-checked={settings.s.sleepFinishSong}
                        aria-label="Finish the current song"
                        onclick={toggleFinishSong}
                      >
                        <span></span>
                      </button>
                    </div>
                    <p class="setting-note">
                      {#if sleep.waitingForSongEnd}
                        Playback stops when this song ends.
                      {:else if sleepActive}
                        Playback fades out over the last 10 seconds.
                      {:else}
                        The timer runs natively, so it keeps working with the screen off.
                      {/if}
                    </p>
                  </section>

                  <section class="settings-card">
                    <h2 class="h2">Speed</h2>
                    <div class="pb-chips">
                      {#each SPEED_CHIPS as speed (speed)}
                        <button
                          class="chip"
                          class:on={Math.abs(appliedSpeed - speed) < 0.01}
                          aria-pressed={Math.abs(appliedSpeed - speed) < 0.01}
                          onclick={() => void setSpeed(speed)}
                        >
                          {speed}×
                        </button>
                      {/each}
                    </div>
                    <div class="setting-row pb-slider-row">
                      <span class="setting-name">Fine</span>
                      <input
                        class="range"
                        type="range"
                        min="0.5"
                        max="2"
                        step="0.05"
                        value={speedDraft}
                        aria-label="Playback speed"
                        oninput={speedInput}
                        onchange={speedCommit}
                      />
                      <span class="setting-value">{speedDraft.toFixed(2)}×</span>
                    </div>
                    <p class="setting-note">Pitch is preserved at every speed.</p>
                  </section>

                  <section class="settings-card">
                    <h2 class="h2">Crossfade</h2>
                    <div class="setting-row">
                      <span class="setting-name">Gapless playback</span>
                      <button
                        class="switch"
                        class:on={gapless}
                        role="switch"
                        aria-checked={gapless}
                        aria-label="Gapless playback"
                        onclick={toggleGapless}
                      >
                        <span></span>
                      </button>
                    </div>
                    <div class="setting-row pb-slider-row">
                      <label class="setting-name" for="crossfade">Crossfade</label>
                      <input
                        id="crossfade"
                        class="range"
                        type="range"
                        min="0"
                        max="12"
                        step="1"
                        value={crossfade}
                        aria-label="Crossfade seconds"
                        oninput={(event) => setCrossfade(Number(event.currentTarget.value))}
                      />
                      <span class="setting-value">{crossfade === 0 ? 'Off' : `${crossfade} s`}</span>
                    </div>
                    <div class="setting-row">
                      <span class="setting-name">Skip crossfade within albums</span>
                      <button
                        class="switch"
                        class:on={settings.s.crossfadeSkipAlbums}
                        role="switch"
                        aria-checked={settings.s.crossfadeSkipAlbums}
                        aria-label="Skip crossfade within albums"
                        onclick={toggleSkipAlbums}
                      >
                        <span></span>
                      </button>
                    </div>
                    <p class="setting-note">
                      Crossfade and gapless are mutually exclusive. Same-album tracks stay
                      gapless when the album skip is on.
                    </p>
                  </section>
                </div>
              {:else if lyricsLoading}
                <div class="loading-row"><span class="spinner"></span> Looking for lyrics…</div>
              {:else if activeLyrics}
                <div class="lyr-toolbar">
                  <!-- Temporary: which timing these lyrics have, while word sync is being tested. -->
                  <span
                    class="lyr-sync"
                    class:word={activeLyrics.wordSynced}
                    title={activeLyrics.wordSynced
                      ? 'Word-synced (Replay word sync)'
                      : activeLyrics.synced
                        ? 'Line-synced (from Navidrome)'
                        : 'Not synced'}
                  >
                    <Icon name="lyrics" size={12} />
                    {activeLyrics.wordSynced ? 'Word sync' : activeLyrics.synced ? 'Line sync' : 'Unsynced'}
                  </span>
                  {#if activeLyrics.synced}
                    <button
                      class="iconbtn soft"
                      aria-label="Full-screen lyrics"
                      onclick={() => (lyricsFullscreen = true)}
                    >
                      <Icon name="expand" size={18} />
                    </button>
                  {/if}
                </div>
                <div class="lyrics">
                  {#each activeLyrics.line as line, i (i)}
                    <button
                      class="lyr"
                      class:on={i === activeLine}
                      data-line={i}
                      onclick={() => {
                        if (line.start !== undefined) void act(() => ReplayPlayer.seekTo({ positionMs: Math.max(0, Math.round(line.start ?? 0)) }));
                      }}
                    >
                      {#if i === activeLine && line.words?.length}
                        {#each line.words as word, w (w)}<span class="lyr-word" class:sung={position + lyricsLeadMs() >= word.start}>{word.text}</span>{' '}{/each}
                      {:else}
                        {line.value || '·'}
                      {/if}
                    </button>
                  {/each}
                </div>
              {:else}
                <div class="sheet-empty">
                  <Icon name="lyrics" size={24} />
                  <p>No lyrics for this song on the server.</p>
                </div>
              {/if}
            </div>
          </div>
          </div>
{/snippet}

{#if docked}
  <aside class="docked-player" aria-label="Player">
    <div class="dock-head">
      <button
        class="dock-cover"
        aria-label={current ? `Open now playing: ${current.title}` : 'Open now playing'}
        title="Open now playing"
        onclick={() => ui.openNowPlaying()}
      >
        {#if current}
          <Cover url={coverUrl} alt="" className="dock-art" />
        {:else}
          <span class="dock-art dock-art-empty"><Icon name="disc" size={18} /></span>
        {/if}
      </button>
      <div class="dock-actions">
        <button
          class="iconbtn dock-btn"
          aria-label="Devices"
          title="Devices"
          onclick={() => devicesSheet.show()}
        >
          <Icon name="devices" size={18} />
        </button>
        {#if current && player.state.castAvailable !== false}
          <button
            class="iconbtn dock-btn"
            class:on={cast?.active}
            aria-label="Play on"
            title={cast?.active ? `Playing on ${cast.deviceName}` : 'Play on'}
            onclick={() => castSheet.show()}
          >
            <Icon name="cast" size={18} />
          </button>
        {/if}
        <button
          class="iconbtn dock-btn"
          aria-label="Open Now playing"
          title="Now playing"
          onclick={() => ui.openNowPlaying()}
        >
          <Icon name="expand" size={18} />
        </button>
      </div>
    </div>
    {#if current}
      <div class="now-panel docked-panel sheet-open" bind:this={panel}>
        {@render panels()}
      </div>
    {:else}
      <div class="dock-empty">
        <p class="eyebrow">Nothing playing</p>
        <p class="dock-empty-note">Pick a track and its details appear here.</p>
      </div>
    {/if}
  </aside>
{:else}
<div class="now-wrap open">
  <div class="now" role="dialog" aria-modal="true" aria-label="Now playing">
    <canvas class="now-dots" bind:this={canvas} aria-hidden="true"></canvas>
    {#if isDesktop}
      <div class="now-plate" aria-hidden="true"></div>
    {/if}
    <div class="now-content">
      <div class="now-head">
        <button class="iconbtn soft" aria-label="Close now playing" onclick={close}>
          <Icon name="chevronDown" size={22} />
        </button>
        <span class="now-eyebrow">Now playing</span>
        {#if current}
          <button
            class="iconbtn soft"
            aria-label="Devices"
            title="Devices"
            onclick={() => devicesSheet.show()}
          >
            <Icon name="devices" size={20} />
          </button>
          {#if player.state.castAvailable !== false}
            <button
              class="iconbtn soft"
              class:on={cast?.active}
              aria-label="Play on"
              title={cast?.active ? `Playing on ${cast.deviceName}` : 'Play on'}
              onclick={() => castSheet.show()}
            >
              <Icon name="cast" size={20} />
            </button>
          {/if}
          <button
            class="iconbtn soft"
            aria-label="Song options"
            onclick={(event) => {
              if (!current) return;
              const rect = event.currentTarget.getBoundingClientRect();
              songMenu.open(songFromTrack(current), { x: rect.left, y: rect.bottom + 6 });
            }}
          >
            <Icon name="more" size={20} />
          </button>
        {:else}
          <span class="now-spacer"></span>
        {/if}
      </div>

      {#if !current}
        <div class="now-empty">
          <p class="eyebrow">Nothing playing</p>
          <h1 class="np-title">Silence.</h1>
          <p class="np-artist">Pick an album and this screen fills itself.</p>
          <button class="pill" onclick={close}>Go back</button>
        </div>
      {:else}
        <div class="now-art" aria-hidden="true">
          {#each artLayers as layer (layer.key)}
            <div
              class="art-layer"
              class:art-leaving={layer.leaving}
              class:anim-enter-next={layer.entering && !layer.leaving && layer.dir === 'next'}
              class:anim-enter-prev={layer.entering && !layer.leaving && layer.dir === 'previous'}
              class:anim-enter-fade={layer.entering && !layer.leaving && layer.dir === 'other'}
              class:anim-leave-next={layer.leaving && layer.dir === 'next'}
              class:anim-leave-prev={layer.leaving && layer.dir === 'previous'}
              class:anim-leave-fade={layer.leaving && layer.dir === 'other'}
            >
              <Cover url={layer.url} alt="" className="art-fill" eager />
            </div>
          {/each}
        </div>
        {#if !isDesktop && cast?.active}
          <div class="np-cast-bubble" class:hidden={sheetOpen}>{@render castBar()}</div>
        {/if}
        <div class="now-panel" class:sheet-open={sheetOpen} bind:this={panel}>
          <button
            class="np-handle"
            aria-controls="np-sheet"
            aria-expanded={sheetOpen}
            aria-label={sheetOpen ? 'Collapse now playing details' : 'Expand now playing details'}
            onpointerdown={handlePointerDown}
            onkeydown={(event) => {
              if (event.key === 'Enter' || event.key === ' ') {
                event.preventDefault();
                setSheet(!sheetOpen);
              }
            }}
          >
            <span></span>
          </button>
          {@render panels()}
        </div>
      {/if}
    </div>
  </div>

  </div>
{/if}

{#if lyricsFullscreen}
  <LyricsFullscreen
    lyrics={activeLyrics}
    loading={lyricsLoading}
    onclose={() => (lyricsFullscreen = false)}
  />
{/if}
