<script lang="ts">
  import { onMount } from 'svelte';
  import { Capacitor } from '@capacitor/core';
  import { ReplayPlayer } from '../native/player';
  import type { PlayEvent } from '../native/player';
  import type { Song } from '../api/subsonic';
  import { player } from '../stores/player.svelte';
  import { plays } from '../stores/plays.svelte';
  import { libraryData } from '../stores/library-data.svelte';
  import { ui } from '../stores/ui.svelte';
  import { songMenu } from '../stores/song-menu.svelte';
  import { toast } from '../stores/toast.svelte';
  import { songFromTrack } from '../play';
  import { longpress } from '../actions/longpress';
  import { friendlyError } from '../api/subsonic';
  import { coverArt } from '../api/art';
  import { groupByDay, playsSince, sumMs, topArtists, isToday } from '../plays';
  import {
    clock,
    dateTimeLabel,
    dayLabel,
    END_WORDS,
    humanDuration,
    isSkip,
    isStream,
    plural,
    START_WORDS,
    timeLabel,
    weekStart,
  } from '../format';
  import Icon from '../components/Icon.svelte';
  import Sheet from '../components/Sheet.svelte';
  import Cover from '../components/Cover.svelte';
  import Segmented from '../components/Segmented.svelte';
  import StatsScreen from './StatsScreen.svelte';

  type Filter = 'all' | 'streams' | 'skips';
  type ActivityView = 'stats' | 'log';

  const VIEWS: { value: ActivityView; label: string }[] = [
    { value: 'stats', label: 'Stats' },
    { value: 'log', label: 'Log' },
  ];
  const VIEW_KEY = 'rp.activityView.v1';

  function loadView(): ActivityView {
    try {
      const saved = localStorage.getItem(VIEW_KEY);
      if (saved === 'stats' || saved === 'log') return saved;
    } catch {
      // session only
    }
    return 'stats';
  }

  let view = $state<ActivityView>(loadView());

  function setView(value: string): void {
    if (value !== 'stats' && value !== 'log') return;
    view = value;
    try {
      localStorage.setItem(VIEW_KEY, value);
    } catch {
      // session only
    }
  }

  const FILTERS: { value: Filter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'streams', label: 'Streams' },
    { value: 'skips', label: 'Skips' },
  ];
  const CHART_ROWS = 12;

  const FILTER_KEY = 'rp.activityFilter.v1';
  // The log filter is remembered across restarts, like the Library sort.
  let filter = $state<Filter>(loadFilter());

  function loadFilter(): Filter {
    try {
      const saved = localStorage.getItem(FILTER_KEY);
      return FILTERS.some((option) => option.value === saved) ? (saved as Filter) : 'all';
    } catch {
      return 'all';
    }
  }

  function setFilter(value: Filter): void {
    filter = value;
    try {
      localStorage.setItem(FILTER_KEY, value);
    } catch {
      // session only
    }
  }
  let expanded = $state<string | null>(null);
  let pendingScrobbles = $state(0);
  let exportText = $state('');
  let showExport = $state(false);
  let exporting = $state(false);

  const current = $derived(player.currentPlay && player.currentPlay.end === null ? player.currentPlay : null);
  const all = $derived(plays.merged(player.currentPlay));
  const today = $derived(all.filter((play) => isToday(play.start)));
  const week = $derived(playsSince(all, weekStart()));
  const todayMs = $derived(sumMs(today));
  const weekMs = $derived(sumMs(week));
  const todayClosed = $derived(today.filter((play) => play.end !== null));
  const weekClosed = $derived(week.filter((play) => play.end !== null));
  const todayStreams = $derived(todayClosed.filter((play) => play.msPlayed >= 30000).length);
  const weekStreams = $derived(weekClosed.filter((play) => play.msPlayed >= 30000).length);
  const weekSkips = $derived(weekClosed.length - weekStreams);
  const streamPct = $derived(weekClosed.length ? Math.round((weekStreams / weekClosed.length) * 100) : 0);
  const top = $derived(topArtists(week, 1)[0]);

  const closed = $derived(all.filter((play) => play.end !== null));
  const filteredClosed = $derived(
    closed.filter((play) => {
      if (filter === 'streams') return isStream(play);
      if (filter === 'skips') return isSkip(play);
      return true;
    }),
  );
  const groups = $derived(groupByDay(filteredClosed));
  const albumCount = $derived(new Set(all.map((play) => play.track.album).filter(Boolean)).size);

  const hours = $derived.by(() => {
    const bucket = new Array<number>(24).fill(0);
    for (const play of today) {
      const h = new Date(play.start).getHours();
      if (h >= 0 && h < 24) bucket[h] += play.msPlayed;
    }
    return bucket;
  });
  const maxHourMs = $derived(Math.max(...hours, 0));
  const peakHour = $derived(hours.indexOf(maxHourMs));

  onMount(() => {
    void plays.init();
    void loadPending();
  });

  async function loadPending(): Promise<void> {
    try {
      const res = await ReplayPlayer.getScrobbleQueue();
      pendingScrobbles = res.pending;
    } catch {
      pendingScrobbles = 0;
    }
  }

  function reasonText(play: PlayEvent): string {
    const from = START_WORDS[play.reasonStart] ?? 'unknown';
    if (play.end === null) return `${from} → ${player.state.playing ? 'playing' : 'paused'}`;
    const to = play.reasonEnd ? (END_WORDS[play.reasonEnd] ?? 'unknown') : 'ended';
    return `${from} → ${to}`;
  }

  function flagsText(play: PlayEvent): string {
    const flags: string[] = [];
    if (play.shuffle) flags.push('Shuffle');
    if (play.offline) flags.push('Offline');
    if (play.localFromDownload) flags.push('Downloaded');
    if (play.localScrobbled) flags.push('Scrobbled');
    return flags.join(' · ');
  }

  function coverFor(play: PlayEvent): string {
    return coverArt(play.track.navidromeId, 80);
  }

  /** A log entry keeps only the basics; use the queue or library copy when it is around. */
  function songFor(track: PlayEvent['track']): Song {
    const queued = player.queue.items.find((item) => item.id === track.navidromeId);
    if (queued) return songFromTrack(queued);
    const stored = libraryData.tracks.find((item) => item.id === track.navidromeId);
    if (stored) return stored;
    return songFromTrack(track);
  }

  function fraction(play: PlayEvent): number {
    const duration = play.track.durationMs || 1;
    return Math.min(100, (play.msPlayed / duration) * 100);
  }

  async function deletePlay(play: PlayEvent): Promise<void> {
    if (!confirm('Delete this play record? It cannot be undone.')) return;
    try {
      await ReplayPlayer.deletePlay({ id: play.id });
      plays.remove(play.id);
      expanded = null;
      toast.show('Record deleted');
      await loadPending();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function clearAll(): Promise<void> {
    if (!confirm('Delete every play record on this device? This cannot be undone.')) return;
    try {
      await ReplayPlayer.clearPlays();
      plays.clear();
      expanded = null;
      toast.show('Listening log cleared');
      await loadPending();
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function exportAll(): Promise<void> {
    if (exporting) return;
    exporting = true;
    try {
      const records = await plays.all();
      const json = JSON.stringify(records, null, 2);
      if (Capacitor.isNativePlatform()) {
        exportText = json;
        showExport = true;
      } else {
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const link = document.createElement('a');
        link.href = url;
        link.download = `replay-listening-log-${new Date().toISOString().slice(0, 10)}.json`;
        document.body.appendChild(link);
        link.click();
        link.remove();
        setTimeout(() => URL.revokeObjectURL(url), 10_000);
        toast.show(`Exported ${records.length} ${plural(records.length, 'record')}`);
      }
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      exporting = false;
    }
  }

  async function copyExport(): Promise<void> {
    try {
      await navigator.clipboard.writeText(exportText);
      toast.show('Copied to clipboard');
    } catch {
      toast.error('Could not copy — select the text and copy it by hand.');
    }
  }
</script>

<main class="screen active">
  <header class="shead act-head">
    <span class="eyebrow">Tracking on</span>
    <h1 class="h1">Activity</h1>
    <p class="sub">
      {week.length} {plural(week.length, 'play')} · {weekStreams} streams · {weekSkips} skips this week
      {#if pendingScrobbles > 0} · {pendingScrobbles} pending{/if}
    </p>
    <button class="iconbtn soft act-gear" aria-label="Settings" onclick={() => ui.openSettings()}>
      <Icon name="settings" size={20} />
    </button>
  </header>

  <Segmented options={VIEWS} value={view} onchange={setView} label="Activity view" />

  {#if view === 'stats'}
    <StatsScreen />
  {:else}
  <div class="act-grid">
    <div class="act-card">
      <span class="act-label">Today</span>
      <div class="act-num"><span>{Math.round(todayMs / 60000)}</span><span class="stat-unit">min</span></div>
      <div class="act-sub">{today.length} {plural(today.length, 'play')} · {todayStreams} streams</div>
    </div>
    <div class="act-card">
      <span class="act-label">This week</span>
      <div class="act-num"><span>{Math.round(weekMs / 60000)}</span><span class="stat-unit">min</span></div>
      <div class="act-sub">{week.length} {plural(week.length, 'play')} · {weekSkips} skips</div>
    </div>
    <div class="act-card">
      <span class="act-label">Streams vs skips</span>
      <div class="act-num"><span>{streamPct}%</span><span class="stat-unit">streams</span></div>
      <div class="act-sub">{weekStreams} streams · {weekSkips} skips</div>
    </div>
    <div class="act-card">
      <span class="act-label">Top artist</span>
      <div class="act-num"><span class="act-name">{top?.title ?? '—'}</span></div>
      <div class="act-sub">
        {top ? `${Math.round(top.ms / 60000)} min · ${top.plays} ${plural(top.plays, 'play')}` : 'No plays yet'}
      </div>
    </div>
  </div>

  <div class="act-chart">
    <div class="card">
      <div class="chart-head">
        <span class="h2">Listening by hour</span>
        <span class="chart-note">{maxHourMs > 0 ? `Peak ${String(peakHour).padStart(2, '0')}:00` : 'No plays yet'}</span>
      </div>
      <div
        class="dotchart"
        role="img"
        aria-label={maxHourMs > 0 ? `Listening by hour today. Peak at ${String(peakHour).padStart(2, '0')}:00.` : 'No plays today yet.'}
      >
        {#each hours as ms, hour (hour)}
          {@const count = maxHourMs > 0 && ms > 0 ? Math.max(1, Math.round((ms / maxHourMs) * CHART_ROWS)) : 0}
          <span class="dcol" title={`${String(hour).padStart(2, '0')}:00 · ${Math.round(ms / 60000)} min`}>
            {#each Array(CHART_ROWS) as _, i (i)}
              <span class="ddot" class:on={i >= CHART_ROWS - count}></span>
            {/each}
          </span>
        {/each}
      </div>
      <div class="axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>24</span></div>
    </div>
  </div>

  <div class="log-head">
    <h2 class="h2">Listening log</h2>
    <span class="mini-note">{all.length} {plural(all.length, 'record')} · {albumCount} {plural(albumCount, 'album')}</span>
  </div>

  <div class="chips" role="group" aria-label="Filter plays">
    {#each FILTERS as option (option.value)}
      <button
        class="chip"
        class:on={filter === option.value}
        aria-pressed={filter === option.value}
        onclick={() => setFilter(option.value)}
      >
        {option.label}
      </button>
    {/each}
  </div>

  {#if current}
    {@const openExpanded = expanded === current.id}
    <article class="nowrec">
      <div class="node"><Cover url={coverFor(current)} alt="" /></div>
      <div class="rec-card tinted">
        <button
          class="rec-main"
          aria-expanded={openExpanded}
          aria-label={`Now playing record for ${current.track.title}`}
          use:longpress={{ onLongPress: () => songMenu.open(songFor(current.track)) }}
          onclick={() => (expanded = openExpanded ? null : current.id)}
        >
          <span class="rec-top">
            <span class="now-flag">
              <span class="live-dot" class:is-on={player.state.playing}></span>Now ·
              {player.state.playing ? 'Playing' : 'Paused'}
            </span>
            <span class="rec-reason">{reasonText(current)}</span>
          </span>
          <span class="rec-title">{current.track.title}</span>
          <span class="rec-artist">{current.track.artist}</span>
          <span class="rec-bottom">
            <span class="rec-count">{clock(current.msPlayed)} / {clock(current.track.durationMs)}</span>
            <span class="frac tint"><i style={`width:${fraction(current).toFixed(2)}%`}></i></span>
          </span>
        </button>
        {#if openExpanded}
          <div class="rec-body">
            <dl class="fields">
              <div><dt>Started</dt><dd>{dateTimeLabel(current.start)}</dd></div>
              <div><dt>Ended</dt><dd>—</dd></div>
              <div><dt>Listened</dt><dd>{clock(current.msPlayed)}</dd></div>
              <div><dt>Length</dt><dd>{clock(current.track.durationMs)}</dd></div>
              <div><dt>Start reason</dt><dd><code>{current.reasonStart}</code></dd></div>
              <div><dt>Seeks</dt><dd>{current.seeks}</dd></div>
              <div><dt>Type</dt><dd>{current.msPlayed >= 30000 ? 'stream' : 'short'}</dd></div>
              <div><dt>Record</dt><dd><code>{current.id}</code></dd></div>
            </dl>
            <pre class="raw">{JSON.stringify(current, null, 2)}</pre>
            <p class="muted-line">This play is still open; it can be deleted once it ends.</p>
          </div>
        {/if}
      </div>
    </article>
  {/if}

  {#each groups as group (group.key)}
    <section class="day">
      <div class="day-head">
        <h2 class="h2">{group.label || dayLabel(group.plays[0]?.start ?? '')}</h2>
        <span class="mini-note">
          {humanDuration(group.ms)} · {group.plays.length} {plural(group.plays.length, 'play')}
        </span>
      </div>
      <div class="timeline">
        {#each group.plays as play (play.id)}
          {@const active = expanded === play.id}
          <article class="rec">
            <div class="node"><Cover url={coverFor(play)} alt="" /></div>
            <div class="rec-card">
              <button
                class="rec-main"
                aria-expanded={active}
                aria-label={`${play.track.title} by ${play.track.artist} at ${timeLabel(play.start)}`}
                use:longpress={{ onLongPress: () => songMenu.open(songFor(play.track)) }}
                onclick={() => (expanded = active ? null : play.id)}
              >
                <span class="rec-top">
                  <span class="rec-time">{timeLabel(play.start)}</span>
                  <span class="rec-reason">{reasonText(play)}</span>
                </span>
                <span class="rec-title">{play.track.title}</span>
                <span class="rec-artist">{play.track.artist}</span>
                <span class="rec-bottom">
                  <span class="rec-count">{clock(play.msPlayed)} / {clock(play.track.durationMs)}</span>
                  <span class="frac"><i style={`width:${fraction(play).toFixed(2)}%`}></i></span>
                  {#if flagsText(play)}<span class="rec-flags">{flagsText(play)}</span>{/if}
                </span>
              </button>
              {#if active}
                <div class="rec-body">
                  <dl class="fields">
                    <div><dt>Started</dt><dd>{dateTimeLabel(play.start)}</dd></div>
                    <div><dt>Ended</dt><dd>{dateTimeLabel(play.end)}</dd></div>
                    <div><dt>Listened</dt><dd>{clock(play.msPlayed)}</dd></div>
                    <div><dt>Length</dt><dd>{clock(play.track.durationMs)}</dd></div>
                    <div><dt>Start reason</dt><dd><code>{play.reasonStart}</code></dd></div>
                    <div><dt>End reason</dt><dd><code>{play.reasonEnd ?? '—'}</code></dd></div>
                    <div><dt>Seeks</dt><dd>{play.seeks}</dd></div>
                    <div><dt>Type</dt><dd>{isStream(play) ? 'stream' : 'short'}</dd></div>
                    <div><dt>Flags</dt><dd>{flagsText(play) || '—'}</dd></div>
                    <div><dt>Device</dt><dd>{play.device}</dd></div>
                    <div><dt>Source</dt><dd>{play.source}</dd></div>
                    <div><dt>Record</dt><dd><code>{play.id}</code></dd></div>
                  </dl>
                  <pre class="raw">{JSON.stringify(play, null, 2)}</pre>
                  <button class="text-btn danger" onclick={() => deletePlay(play)}>Delete this record</button>
                </div>
              {/if}
            </div>
          </article>
        {/each}
      </div>
    </section>
  {/each}

  {#if filteredClosed.length === 0 && !plays.loading}
    <div class="empty">
      <Icon name="log" size={24} />
      <p>
        {#if filter === 'all'}
          No plays recorded yet. Play something and this page fills itself.
        {:else if filter === 'skips'}
          No skips in the loaded records. Either patience or a very good queue.
        {:else}
          No streams yet. Everything so far has been a brief visit.
        {/if}
      </p>
    </div>
  {/if}

  {#if plays.error}
    <div class="error-box">{plays.error}</div>
  {/if}

  <div class="act-foot">
    {#if plays.loading}
      <div class="loading-row"><span class="spinner"></span> Loading more records…</div>
    {:else if !plays.done}
      <button class="btn ghost wide" onclick={() => plays.loadMore()}>Load more</button>
    {:else if all.length > 0}
      <p class="muted-line end-note">That's the beginning of the log.</p>
    {/if}
    <div class="text-actions">
      <button class="text-btn" onclick={exportAll} disabled={exporting}>
        <Icon name="download" size={15} /> {exporting ? 'Collecting…' : 'Export JSON'}
      </button>
      <button class="text-btn danger" onclick={clearAll}>Clear all</button>
    </div>
  </div>
  {/if}
</main>

<Sheet open={showExport} title="Export JSON" onclose={() => (showExport = false)}>
  <p class="muted-line">
    {exportText.length.toLocaleString()} characters. Copy this into a file — the browser cannot
    download files on this device.
  </p>
  <textarea class="export-area" readonly bind:value={exportText}></textarea>
  <button class="btn wide" onclick={copyExport}>Copy to clipboard</button>
</Sheet>
