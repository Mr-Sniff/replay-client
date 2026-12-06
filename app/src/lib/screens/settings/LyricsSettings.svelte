<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { ReplayPlayer } from '../../native/player';
  import type { WordSyncOverview, WordSyncRequest } from '../../native/player';
  import { settings } from '../../stores/settings.svelte';
  import { toast } from '../../stores/toast.svelte';
  import { friendlyError } from '../../api/subsonic';

  let overview = $state<WordSyncOverview>({ requests: [] });
  let showAllQueued = $state(false);
  let showAllDone = $state(false);
  const LIST_LIMIT = 50;
  /** Roughly one song a minute on the server (Demucs + alignment, sometimes Whisper). */
  const SECONDS_PER_SONG = 70;

  // Older servers only send `requests`; derive the groups from it then.
  const processing = $derived(
    overview.processing ?? overview.requests.filter((r) => r.status === 'processing' && !r.done),
  );
  const queued = $derived(
    overview.queued ??
      overview.requests
        .filter((r) => r.status === 'queued' && !r.done)
        .sort((a, b) => String(a.requestedAt).localeCompare(String(b.requestedAt))),
  );
  const failed = $derived(overview.failed ?? overview.requests.filter((r) => r.status === 'failed' && !r.done));
  const done = $derived(
    overview.done ??
      overview.requests
        .filter((r) => r.done || r.status === 'done')
        .map((r) => ({ songId: r.songId, title: r.title, artist: r.artist }))
        .sort((a, b) => a.title.localeCompare(b.title)),
  );
  const queueEta = $derived.by(() => {
    const seconds = (queued.length + processing.length) * SECONDS_PER_SONG;
    if (!seconds) return '';
    const minutes = Math.round(seconds / 60);
    return minutes < 60 ? `about ${minutes} min left` : `about ${Math.round(minutes / 6) / 10} h left`;
  });
  const empty = $derived(!processing.length && !queued.length && !failed.length && !done.length);
  let wordSyncTimer: ReturnType<typeof setInterval> | null = null;

  const replayReady = $derived(Boolean(settings.s.replayServer && settings.s.replayToken));

  onMount(() => {
    startWordSync();
  });

  onDestroy(() => {
    stopWordSync();
  });

  function startWordSync(): void {
    if (wordSyncTimer) return;
    void loadWordSyncRequests();
    wordSyncTimer = setInterval(() => {
      if (document.visibilityState === 'hidden') return;
      void loadWordSyncRequests();
    }, 5000);
  }

  function stopWordSync(): void {
    if (!wordSyncTimer) return;
    clearInterval(wordSyncTimer);
    wordSyncTimer = null;
  }

  async function loadWordSyncRequests(): Promise<void> {
    if (!settings.s.replayServer || !settings.s.replayToken) {
      overview = { requests: [] };
      return;
    }
    try {
      overview = await ReplayPlayer.getWordSyncRequests();
    } catch {
      // keep the last list; the next tick tries again
    }
  }

  async function retryWordSync(request: WordSyncRequest): Promise<void> {
    try {
      await ReplayPlayer.requestWordSync({
        songId: request.songId,
        title: request.title,
        artist: request.artist,
        album: request.album,
      });
      toast.show('Word sync requested');
      await loadWordSyncRequests();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  function wordSyncStatus(request: WordSyncRequest): string {
    if (request.done || request.status === 'done') return 'Done';
    if (request.status === 'processing') return request.stage ? `Working: ${request.stage}` : 'Working';
    if (request.status === 'failed') return `Failed: ${request.error || 'unknown error'}`;
    return 'Queued';
  }

  function relativeTime(value?: string | null): string {
    const at = value ? Date.parse(value) : NaN;
    if (!Number.isFinite(at)) return '';
    const minutes = Math.round((Date.now() - at) / 60000);
    if (minutes < 1) return 'just now';
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.round(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    return `${Math.round(hours / 24)} d ago`;
  }
</script>

<section class="settings-card">
  <h2 class="h2">Lyrics</h2>
  <div class="setting-row">
    <label class="setting-name" for="lyrics-style">Full-screen style</label>
    <select
      id="lyrics-style"
      class="select"
      value={settings.s.lyricsStyle}
      onchange={(e) =>
        void settings.patch({
          lyricsStyle: e.currentTarget.value as 'classic' | 'bold' | 'poster',
        })}
    >
      <option value="classic">Classic</option>
      <option value="bold">Bold</option>
      <option value="poster">Poster</option>
    </select>
  </div>
  <p class="setting-note">
    Classic shows the line word by word, Bold shows the whole line in large type, and Poster is
    a kinetic word cloud for word-synced songs.
  </p>
  <div class="setting-row">
    <span class="setting-name">Accent colour</span>
    <button
      class="switch"
      class:on={settings.s.lyricsAccent}
      role="switch"
      aria-checked={settings.s.lyricsAccent}
      aria-label="Use the accent colour for lyrics"
      onclick={() => settings.patch({ lyricsAccent: !settings.s.lyricsAccent })}
    >
      <span></span>
    </button>
  </div>
  <p class="setting-note">
    Full-screen lyrics use the current song's accent instead of off-white.
  </p>
</section>

{#if replayReady}
  <section class="settings-card word-sync-card">
    <h2 class="h2">Word sync</h2>
    <p class="setting-note">
      Ask Replay to align this song's lyrics word by word. Requests are processed on the host,
      one song at a time; finished lyrics unlock the Poster style.
    </p>
    {#if empty}
      <p class="setting-note word-sync-empty">
        No word-sync requests yet. Long-press a song, album, playlist or artist and choose Request
        word sync.
      </p>
    {/if}

    {#if processing.length}
      <h3 class="word-sync-head">Processing now</h3>
      {#each processing as request (request.songId)}
        <div class="setting-row word-sync-row">
          <span class="setting-name word-sync-song">
            {request.title || request.songId}{request.artist ? ` · ${request.artist}` : ''}
          </span>
          <span class="word-sync-status is-working">{wordSyncStatus(request)}</span>
          <span class="word-sync-time">{relativeTime(request.updatedAt ?? request.requestedAt)}</span>
        </div>
      {/each}
    {/if}

    {#if queued.length}
      <h3 class="word-sync-head">
        Queued <span class="word-sync-count">{queued.length} · {queueEta}</span>
      </h3>
      {#each showAllQueued ? queued : queued.slice(0, LIST_LIMIT) as request, i (request.songId)}
        <div class="setting-row word-sync-row compact">
          <span class="word-sync-pos">{i + 1}</span>
          <span class="setting-name word-sync-song">
            {request.title || request.songId}{request.artist ? ` · ${request.artist}` : ''}
          </span>
        </div>
      {/each}
      {#if queued.length > LIST_LIMIT}
        <button class="text-btn accent word-sync-more" onclick={() => (showAllQueued = !showAllQueued)}>
          {showAllQueued ? 'Show less' : `Show all ${queued.length}`}
        </button>
      {/if}
    {/if}

    {#if failed.length}
      <h3 class="word-sync-head">Failed <span class="word-sync-count">{failed.length}</span></h3>
      {#each failed as request (request.songId)}
        <div class="setting-row word-sync-row">
          <span class="setting-name word-sync-song">
            {request.title || request.songId}{request.artist ? ` · ${request.artist}` : ''}
          </span>
          <span class="word-sync-status is-failed">{wordSyncStatus(request)}</span>
          <button class="text-btn accent word-sync-retry" onclick={() => retryWordSync(request)}>
            Retry
          </button>
        </div>
      {/each}
    {/if}

    {#if done.length}
      <h3 class="word-sync-head">Word-synced <span class="word-sync-count">{done.length}</span></h3>
      {#each showAllDone ? done : done.slice(0, LIST_LIMIT) as song (song.songId)}
        <div class="setting-row word-sync-row compact">
          <span class="setting-name word-sync-song">
            {song.title}{song.artist ? ` · ${song.artist}` : ''}
          </span>
          <span class="word-sync-status is-done">Done</span>
        </div>
      {/each}
      {#if done.length > LIST_LIMIT}
        <button class="text-btn accent word-sync-more" onclick={() => (showAllDone = !showAllDone)}>
          {showAllDone ? 'Show less' : `Show all ${done.length}`}
        </button>
      {/if}
    {/if}
  </section>
{/if}

<style>
  .word-sync-row {
    flex-wrap: wrap;
    gap: 4px 10px;
  }
  .word-sync-row.compact {
    flex-wrap: nowrap;
    min-height: 38px;
  }
  .word-sync-row.compact .word-sync-song { flex: 1 1 auto; }
  .word-sync-head {
    margin: 18px 0 4px;
    font-size: var(--fs-13);
    font-weight: 700;
    letter-spacing: .02em;
    color: var(--text-1, var(--white));
  }
  .word-sync-count {
    margin-left: 6px;
    font-weight: 500;
    color: var(--text-2);
  }
  .word-sync-pos {
    width: 2.2em;
    flex: none;
    color: var(--text-2);
    font-size: var(--fs-11);
    font-variant-numeric: tabular-nums;
  }
  .word-sync-more { padding: 10px 0 0; }
  .word-sync-song {
    flex: 1 1 100%;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .word-sync-status {
    padding: 2px 9px;
    border-radius: 999px;
    background: var(--panel-2);
    color: var(--text-2);
    font-size: var(--fs-11);
    font-weight: 600;
    letter-spacing: .01em;
  }
  .word-sync-status.is-working { color: var(--tint-ink); }
  .word-sync-status.is-done {
    background: color-mix(in srgb, var(--tint-1) 16%, transparent);
    color: var(--tint-ink);
  }
  .word-sync-status.is-failed { color: #ff8f86; }
  .word-sync-time {
    color: var(--text-2);
    font-size: var(--fs-11);
    font-variant-numeric: tabular-nums;
  }
  .word-sync-retry {
    padding: 0;
    margin-left: auto;
  }
</style>
