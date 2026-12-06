<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import type { PlayEvent } from '../native/player';
  import { plays } from '../stores/plays.svelte';
  import { settings } from '../stores/settings.svelte';
  import { ui } from '../stores/ui.svelte';
  import { songMenu } from '../stores/song-menu.svelte';
  import { songFromTrack } from '../play';
  import { humanDuration, plural } from '../format';
  import { statsFor, type StatsPeriod, type TopItem } from '../stats/compute';
  import Segmented from '../components/Segmented.svelte';
  import StatsTopList from '../components/StatsTopList.svelte';
  import Icon from '../components/Icon.svelte';

  const PERIOD_KEY = 'rp.statsPeriod.v1';
  const GROUP_KEY = 'rp.statsGroup.v1';
  const PERIODS: { value: StatsPeriod; label: string }[] = [
    { value: 'week', label: 'Week' },
    { value: 'month', label: 'Month' },
    { value: 'year', label: 'Year' },
    { value: 'all', label: 'All' },
  ];
  type StatsGroup = 'overview' | 'skips' | 'sessions' | 'sources' | 'habits';
  const GROUPS: { value: StatsGroup; label: string }[] = [
    { value: 'overview', label: 'Overview' },
    { value: 'skips', label: 'Skips & completion' },
    { value: 'sessions', label: 'Sessions & discovery' },
    { value: 'sources', label: 'Sources' },
    { value: 'habits', label: 'Habits' },
  ];
  const WEEKDAYS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

  function loadPeriod(): StatsPeriod {
    try {
      const saved = localStorage.getItem(PERIOD_KEY);
      if (PERIODS.some((option) => option.value === saved)) return saved as StatsPeriod;
    } catch {
      // session only
    }
    return 'week';
  }

  function loadGroup(): StatsGroup {
    try {
      const saved = localStorage.getItem(GROUP_KEY);
      if (GROUPS.some((option) => option.value === saved)) return saved as StatsGroup;
    } catch {
      // session only
    }
    return 'overview';
  }

  let period = $state<StatsPeriod>(loadPeriod());
  let group = $state<StatsGroup>(loadGroup());
  // Raw: the log can hold tens of thousands of records; deep proxies would only cost time.
  let records: PlayEvent[] = $state.raw([]);
  let loading = $state(true);
  let refreshedRev = -1;
  let refreshing = false;

  const stats = $derived(
    statsFor(records.length ? records : plays.plays, period, plays.rev),
  );

  onMount(() => {
    void plays.init();
    void refresh();
  });

  // A closed play arrives, is deleted or the log is cleared: rebuild from every record.
  $effect(() => {
    const rev = plays.rev;
    if (rev === refreshedRev) return;
    untrack(() => void refresh());
  });

  async function refresh(): Promise<void> {
    if (refreshing) return;
    refreshing = true;
    try {
      records = await plays.all();
      refreshedRev = plays.rev;
    } catch {
      // keep what the store already has
    } finally {
      refreshing = false;
      loading = false;
      // A play closed while we were reading: fetch once more so it is not missed.
      if (plays.rev !== refreshedRev) void refresh();
    }
  }

  function setPeriod(value: string): void {
    const next = PERIODS.find((option) => option.value === value);
    if (!next) return;
    period = next.value;
    try {
      localStorage.setItem(PERIOD_KEY, next.value);
    } catch {
      // session only
    }
  }

  function setGroup(value: StatsGroup): void {
    if (group === value) return;
    group = value;
    try {
      localStorage.setItem(GROUP_KEY, value);
    } catch {
      // session only
    }
  }

  function pct(value: number): number {
    return Math.round(Math.max(0, Math.min(1, value)) * 100);
  }

  function barWidth(value: number, max: number): string {
    return `${value > 0 && max > 0 ? Math.max(3, Math.round((value / max) * 100)) : 0}%`;
  }

  function heatOpacity(value: number, max: number): string {
    if (value <= 0 || max <= 0) return '0';
    return (0.18 + 0.82 * (value / max)).toFixed(2);
  }

  function dayLabel(key: string): string {
    const [y, m, d] = key.split('-').map(Number);
    if (!y || !m || !d) return key;
    return new Date(y, m - 1, d).toLocaleDateString('en-GB', {
      weekday: 'short',
      day: 'numeric',
      month: 'short',
    });
  }

  function dayLabelFromIso(iso: string): string {
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return '—';
    return d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  }

  function signedPts(delta: number): string {
    const points = Math.round(delta * 100);
    return `${points > 0 ? '+' : ''}${points} pts`;
  }

  function trendWord(delta: number): string {
    return delta > 0.005 ? 'More skipping lately' : delta < -0.005 ? 'Fewer skips lately' : 'Holding steady';
  }

  function openSong(track: PlayEvent['track'] | undefined, event?: MouseEvent): void {
    if (!track) return;
    songMenu.open(
      songFromTrack(track),
      event ? { x: event.clientX, y: event.clientY } : undefined,
    );
  }

  function openArtist(item: TopItem): void {
    if (item.navId) ui.openArtist(item.navId);
  }

  function openAlbum(item: TopItem): void {
    if (item.navId) ui.openAlbum(item.navId);
  }

  function openPlaylist(item: TopItem): void {
    if (item.navId) ui.openPlaylist(item.navId);
  }

  const maxSkipSong = $derived(
    Math.max(1, ...stats.skips.mostSkipped.map((entry) => entry.skips)),
  );
  const maxNetwork = $derived(Math.max(1, ...stats.offline.networks.map((entry) => entry.ms)));
  const maxFormat = $derived(Math.max(1, ...stats.offline.formats.map((entry) => entry.ms)));
  const maxOutput = $derived(Math.max(1, ...stats.outputs.types.map((entry) => entry.ms)));
  const maxStart = $derived(Math.max(1, ...stats.context.starts.map((entry) => entry.ms)));
  const maxSessionStart = $derived(
    Math.max(1, ...stats.sessions.starts.map((entry) => entry.count)),
  );
</script>

<div class="stats-panel">
  <div class="st-top">
    {#if settings.s.replayServer}
      <a
        class="text-btn accent st-open"
        href={settings.s.replayServer}
        target="_blank"
        rel="noopener noreferrer"
      >
        <Icon name="expand" size={15} /> Open in Replay
      </a>
    {:else}
      <button class="text-btn accent st-open" onclick={() => ui.openSettings('tracking')}>
        <Icon name="settings" size={15} /> Set up Replay for the full site
      </button>
    {/if}
    <span class="mini-note">This device only</span>
  </div>

  <Segmented
    options={PERIODS}
    value={period}
    onchange={setPeriod}
    label="Stats period"
  />

  <div class="st-groups-nav" role="group" aria-label="Stats group">
    {#each GROUPS as option (option.value)}
      <button
        class="st-group-chip"
        class:on={group === option.value}
        aria-pressed={group === option.value}
        onclick={() => setGroup(option.value)}
      >
        {option.label}
      </button>
    {/each}
  </div>

  <p class="mini-note st-coverage">
    Based on {stats.totalPlays.toLocaleString('en-US')}
    {plural(stats.totalPlays, 'play')} on this device.
    {#if loading}Reading the log…{/if}
  </p>

  {#if stats.totalPlays === 0}
    <div class="empty">
      <Icon name="stats" size={24} />
      <p>
        No closed plays in this period yet. Play something and the numbers write themselves.
      </p>
    </div>
  {:else}
    <div class="st-groups">
      {#if group === 'overview'}
        <!-- ---------------- overview ---------------- -->
        <section class="settings-card st-card st-kpi-card">
          <div class="sec-head">
            <h2 class="h2">Overview</h2>
            <span class="mini-note">{plural(stats.overview.plays, 'play')}</span>
          </div>
          <div class="st-grid">
            <div class="st-kpi">
              <span class="st-kpi-label">Listened</span>
              <span class="st-kpi-value st-ov-minutes">{humanDuration(stats.overview.ms)}</span>
              <span class="st-kpi-note">real time, pauses excluded</span>
            </div>
            <div class="st-kpi">
              <span class="st-kpi-label">Streams</span>
              <span class="st-kpi-value st-ov-streams">{stats.overview.streams.toLocaleString('en-US')}</span>
              <span class="st-kpi-note">plays of 30 s or more</span>
            </div>
            <div class="st-kpi">
              <span class="st-kpi-label">Short plays</span>
              <span class="st-kpi-value">{stats.overview.shorts.toLocaleString('en-US')}</span>
              <span class="st-kpi-note">under 30 seconds</span>
            </div>
            <div class="st-kpi">
              <span class="st-kpi-label">Plays</span>
              <span class="st-kpi-value">{stats.overview.plays.toLocaleString('en-US')}</span>
              <span class="st-kpi-note">closed records</span>
            </div>
          </div>
        </section>

        <section class="settings-card st-card">
          <div class="st-subhead st-lead">
            <span>Top songs</span>
            <span class="mini-note">by minutes</span>
          </div>
          <StatsTopList
            items={stats.overview.songs}
            onpick={(item, event) => openSong(item.track, event)}
          />
        </section>

        <section class="settings-card st-card">
          <div class="st-subhead st-lead">
            <span>Top artists</span>
            <span class="mini-note">by minutes</span>
          </div>
          <StatsTopList items={stats.overview.artists} onpick={openArtist} />
        </section>

        <section class="settings-card st-card">
          <div class="st-subhead st-lead">
            <span>Top albums</span>
            <span class="mini-note">by minutes</span>
          </div>
          <StatsTopList items={stats.overview.albums} onpick={openAlbum} />
        </section>

        <section class="settings-card st-card st-wide">
          <div class="st-subhead st-lead">
            <span>When you listen</span>
            <span class="mini-note">
              {#if stats.overview.busiest}
                peak {WEEKDAYS[stats.overview.busiest.weekday]}
                {String(stats.overview.busiest.hour).padStart(2, '0')}:00
              {:else}
                local time
              {/if}
            </span>
          </div>
          <div
            class="st-heat"
            role="img"
            aria-label={stats.overview.busiest
              ? `Listening heat map, peak ${WEEKDAYS[stats.overview.busiest.weekday]} at ${stats.overview.busiest.hour}:00`
              : 'Listening heat map'}
          >
            {#each stats.overview.heatmap as row, day (day)}
              <span class="st-heat-label">{WEEKDAYS[day]}</span>
              {#each row as value, hour (hour)}
                <span
                  class="st-heat-cell"
                  class:on={value > 0}
                  style:opacity={heatOpacity(value, stats.overview.heatmapMax)}
                  title={`${WEEKDAYS[day]} ${String(hour).padStart(2, '0')}:00 · ${humanDuration(value)}`}
                ></span>
              {/each}
            {/each}
          </div>
          <div class="st-axis"><span>00</span><span>06</span><span>12</span><span>18</span><span>23</span></div>
        </section>
      {:else if group === 'skips'}
        <!-- ---------------- skips ---------------- -->
        <section class="settings-card st-card st-skips">
          <div class="sec-head">
            <h2 class="h2">Skips</h2>
            <span class="mini-note">based on {stats.skips.closed} closed {plural(stats.skips.closed, 'play')}</span>
          </div>
          <div class="st-grid">
            <div class="st-kpi">
              <span class="st-kpi-label">Skip rate</span>
              <span class="st-kpi-value st-skip-rate">{pct(stats.skips.rate)}%</span>
              <span class="st-kpi-note st-skip-total">{stats.skips.skips} ended early</span>
            </div>
            <div class="st-kpi">
              <span class="st-kpi-label">Trend</span>
              <span class="st-kpi-value st-trend {stats.skips.trend.delta > 0.005 ? 'warm' : stats.skips.trend.delta < -0.005 ? 'cool' : ''}">
                {signedPts(stats.skips.trend.delta)}
              </span>
              <span class="st-kpi-note">{trendWord(stats.skips.trend.delta)}</span>
            </div>
          </div>
          <p class="st-note">
            {pct(stats.skips.trend.later)}% in the later half, {pct(stats.skips.trend.earlier)}% in the
            earlier half.
          </p>

          <div class="st-subhead"><span>Where songs are left</span></div>
          <div class="st-skip-hist">
            {#each stats.skips.histogram as bucket (bucket.label)}
              <div class="st-hist-row">
                <span class="st-hist-label">{bucket.label}<small>{bucket.hint}</small></span>
                <span class="st-hist-bar"><i style={`width:${barWidth(bucket.count, Math.max(1, ...stats.skips.histogram.map((entry) => entry.count)))}`}></i></span>
                <span class="st-hist-count">{bucket.count}</span>
              </div>
            {/each}
          </div>

          <div class="st-subhead"><span>Most skipped songs</span></div>
          {#if stats.skips.mostSkipped.length === 0}
            <p class="st-empty">No skips in this period. Patience, or a very good queue.</p>
          {:else}
            {#each stats.skips.mostSkipped as entry (entry.item.id)}
              <button class="st-row" onclick={(event) => openSong(entry.item.track, event)}>
                <span class="st-row-main">
                  <span class="st-row-title">{entry.item.title}</span>
                  <span class="st-row-sub">{entry.item.sub}</span>
                  <span class="st-bar"><i style={`width:${barWidth(entry.skips, maxSkipSong)}`}></i></span>
                </span>
                <span class="st-row-value">
                  {entry.skips} / {entry.closed}
                  <small>{pct(entry.rate)}% skipped</small>
                </span>
              </button>
            {/each}
          {/if}

          <div class="st-subhead"><span>Always finished</span></div>
          {#if stats.skips.alwaysFinished.length === 0}
            <p class="st-empty">No song has been finished twice without a skip yet.</p>
          {:else}
            <div class="st-tags">
              {#each stats.skips.alwaysFinished as item (item.id)}
                <button class="st-tag" onclick={(event) => openSong(item.track, event)}>
                  {item.title}
                  <small>{item.plays}×</small>
                </button>
              {/each}
            </div>
          {/if}

          <div class="st-subhead"><span>Shuffle vs in order</span></div>
          <div class="st-hist-row">
            <span class="st-hist-label">Shuffle<small>{stats.skips.shuffle.closed} plays</small></span>
            <span class="st-hist-bar"><i style={`width:${pct(stats.skips.shuffle.rate)}%`}></i></span>
            <span class="st-hist-count">{pct(stats.skips.shuffle.rate)}%</span>
          </div>
          <div class="st-hist-row">
            <span class="st-hist-label">In order<small>{stats.skips.inOrder.closed} plays</small></span>
            <span class="st-hist-bar"><i style={`width:${pct(stats.skips.inOrder.rate)}%`}></i></span>
            <span class="st-hist-count">{pct(stats.skips.inOrder.rate)}%</span>
          </div>
        </section>

        <!-- ---------------- completion ---------------- -->
        <section class="settings-card st-card">
          <div class="sec-head">
            <h2 class="h2">Completion</h2>
            <span class="mini-note">based on {stats.completion.counted} {plural(stats.completion.counted, 'play')} with a length</span>
          </div>
          <div class="st-grid">
            <div class="st-kpi">
              <span class="st-kpi-label">Average heard</span>
              <span class="st-kpi-value">{pct(stats.completion.average)}%</span>
              <span class="st-kpi-note">of each song</span>
            </div>
            <div class="st-kpi">
              <span class="st-kpi-label">Replayed</span>
              <span class="st-kpi-value">{humanDuration(stats.completion.backMs)}</span>
              <span class="st-kpi-note">jumped back over</span>
            </div>
          </div>

          <div class="st-subhead">
            <span>Albums in one sitting</span>
            <span class="mini-note">{stats.completion.albumCoverage} with track numbers</span>
          </div>
          {#if stats.completion.albumsFinished.length === 0}
            <p class="st-empty">No album was played start to finish in one go yet.</p>
          {:else}
            {#each stats.completion.albumsFinished as album (album.at + album.album)}
              <div class="st-line">
                <span class="st-line-main">
                  <span class="st-row-title">{album.album}</span>
                  <span class="st-row-sub">{album.artist} · {album.tracks} tracks</span>
                </span>
                <span class="st-row-value">{dayLabelFromIso(album.at)}</span>
              </div>
            {/each}
          {/if}

          <div class="st-subhead"><span>Most scrubbed songs</span></div>
          {#if stats.completion.scrubbed.length === 0}
            <p class="st-empty">No seeks recorded in this period.</p>
          {:else}
            {#each stats.completion.scrubbed as entry (entry.item.id)}
              <button class="st-row" onclick={(event) => openSong(entry.item.track, event)}>
                <span class="st-row-main">
                  <span class="st-row-title">{entry.item.title}</span>
                  <span class="st-row-sub">{entry.item.sub}</span>
                </span>
                <span class="st-row-value">
                  {entry.seeks} {plural(entry.seeks, 'seek')}
                  <small>{humanDuration(entry.fwdMs + entry.backMs)} moved</small>
                </span>
              </button>
            {/each}
          {/if}
        </section>
      {:else if group === 'sessions'}
        <!-- ---------------- sessions ---------------- -->
        <section class="settings-card st-card">
          <div class="sec-head">
            <h2 class="h2">Sessions</h2>
            <span class="mini-note">gaps under 15 minutes</span>
          </div>
          <div class="st-grid">
            <div class="st-kpi">
              <span class="st-kpi-label">Sessions</span>
              <span class="st-kpi-value">{stats.sessions.count}</span>
              <span class="st-kpi-note">listening runs</span>
            </div>
            <div class="st-kpi">
              <span class="st-kpi-label">Longest</span>
              <span class="st-kpi-value">{humanDuration(stats.sessions.longestMs)}</span>
              <span class="st-kpi-note">one sitting</span>
            </div>
            <div class="st-kpi">
              <span class="st-kpi-label">Average</span>
              <span class="st-kpi-value">{humanDuration(stats.sessions.averageMs)}</span>
              <span class="st-kpi-note">per session</span>
            </div>
            <div class="st-kpi">
              <span class="st-kpi-label">Songs</span>
              <span class="st-kpi-value">{stats.sessions.averageSongs.toFixed(1)}</span>
              <span class="st-kpi-note">per session</span>
            </div>
          </div>
          <div class="st-subhead"><span>How sessions start</span></div>
          {#each stats.sessions.starts as entry (entry.label)}
            <div class="st-hist-row">
              <span class="st-hist-label">{entry.label}</span>
              <span class="st-hist-bar"><i style={`width:${barWidth(entry.count, maxSessionStart)}`}></i></span>
              <span class="st-hist-count">{entry.count}</span>
            </div>
          {/each}
        </section>

        <!-- ---------------- discovery ---------------- -->
        <section class="settings-card st-card">
          <div class="sec-head">
            <h2 class="h2">Discovery</h2>
            <span class="mini-note">first plays in this period</span>
          </div>
          <div class="st-grid">
            <div class="st-kpi">
              <span class="st-kpi-label">New songs</span>
              <span class="st-kpi-value">{stats.discovery.newSongs}</span>
              <span class="st-kpi-note">heard for the first time</span>
            </div>
            <div class="st-kpi">
              <span class="st-kpi-label">New artists</span>
              <span class="st-kpi-value">{stats.discovery.newArtists}</span>
              <span class="st-kpi-note">first time on this device</span>
            </div>
          </div>

          <div class="st-subhead"><span>On repeat</span><span class="mini-note">5+ plays in a day</span></div>
          {#if stats.discovery.repeated.length === 0}
            <p class="st-empty">No song reached five plays in one day.</p>
          {:else}
            {#each stats.discovery.repeated as entry (entry.item.id + entry.day)}
              <button class="st-row" onclick={(event) => openSong(entry.item.track, event)}>
                <span class="st-row-main">
                  <span class="st-row-title">{entry.item.title}</span>
                  <span class="st-row-sub">{entry.item.sub} · {dayLabel(entry.day)}</span>
                </span>
                <span class="st-row-value">{entry.plays}<small>plays</small></span>
              </button>
            {/each}
          {/if}

          <div class="st-subhead"><span>Comebacks</span><span class="mini-note">back after 6+ months</span></div>
          {#if stats.discovery.comebacks.length === 0}
            <p class="st-empty">Nothing returned from a long break.</p>
          {:else}
            {#each stats.discovery.comebacks as entry (entry.item.id)}
              <button class="st-row" onclick={(event) => openSong(entry.item.track, event)}>
                <span class="st-row-main">
                  <span class="st-row-title">{entry.item.title}</span>
                  <span class="st-row-sub">{entry.item.sub} · {dayLabelFromIso(entry.at)}</span>
                </span>
                <span class="st-row-value">{entry.gapDays}<small>days away</small></span>
              </button>
            {/each}
          {/if}
        </section>
      {:else if group === 'sources'}
        <!-- ---------------- offline & streaming ---------------- -->
        <section class="settings-card st-card">
          <div class="sec-head">
            <h2 class="h2">Offline &amp; streaming</h2>
            <span class="mini-note">{stats.offline.networkCoverage} with network info</span>
          </div>
          <div class="st-grid">
            <div class="st-kpi">
              <span class="st-kpi-label">Offline</span>
              <span class="st-kpi-value">{pct(stats.offline.share)}%</span>
              <span class="st-kpi-note">{humanDuration(stats.offline.offlineMs)} without a server</span>
            </div>
            <div class="st-kpi">
              <span class="st-kpi-label">Stalls</span>
              <span class="st-kpi-value">{humanDuration(stats.offline.stallMs)}</span>
              <span class="st-kpi-note">{stats.offline.stallPlays} {plural(stats.offline.stallPlays, 'play')} waited</span>
            </div>
          </div>

          <div class="st-subhead"><span>Downloaded vs streamed</span></div>
          <div class="st-split">
            <i style={`width:${barWidth(stats.offline.downloadedMs, stats.offline.ms)}`}></i>
          </div>
          <div class="st-legend">
            <span><i class="st-dot"></i>Downloaded {humanDuration(stats.offline.downloadedMs)}</span>
            <span><i class="st-dot faint"></i>Streamed {humanDuration(stats.offline.streamedMs)}</span>
          </div>

          <div class="st-subhead"><span>Network</span></div>
          {#if stats.offline.networks.length === 0}
            <p class="st-empty">No play carried network information.</p>
          {:else}
            {#each stats.offline.networks as entry (entry.label)}
              <div class="st-hist-row">
                <span class="st-hist-label">{entry.label}<small>{entry.plays} plays</small></span>
                <span class="st-hist-bar"><i style={`width:${barWidth(entry.ms, maxNetwork)}`}></i></span>
                <span class="st-hist-count">{humanDuration(entry.ms)}</span>
              </div>
            {/each}
          {/if}
          {#if stats.offline.stallsByNetwork.length > 0}
            <p class="st-note">
              Waiting: {stats.offline.stallsByNetwork.map((entry) => `${entry.label} ${humanDuration(entry.ms)}`).join(' · ')}
            </p>
          {/if}

          <div class="st-subhead"><span>Formats</span></div>
          {#if stats.offline.formats.length === 0}
            <p class="st-empty">No play carried format information.</p>
          {:else}
            {#each stats.offline.formats as entry (entry.codec)}
              <div class="st-hist-row">
                <span class="st-hist-label">
                  {entry.label}
                  <small>
                    {entry.avgBitrate ? `${Math.round(entry.avgBitrate)} kbps` : 'bitrate unknown'}
                    {entry.transcoded > 0 ? ` · ${entry.transcoded} transcoded` : ''}
                  </small>
                </span>
                <span class="st-hist-bar"><i style={`width:${barWidth(entry.ms, maxFormat)}`}></i></span>
                <span class="st-hist-count">{entry.plays}</span>
              </div>
            {/each}
            <p class="st-note">{stats.offline.formatCoverage} plays carried a format; transcoded share is per codec above.</p>
          {/if}
        </section>

        <!-- ---------------- outputs ---------------- -->
        <section class="settings-card st-card">
          <div class="sec-head">
            <h2 class="h2">Devices &amp; outputs</h2>
            <span class="mini-note">this device · split per device is on Replay</span>
          </div>
          {#if stats.outputs.types.length === 0}
            <p class="st-empty">No play carried output information.</p>
          {:else}
            {#each stats.outputs.types as entry (entry.label)}
              <div class="st-hist-row">
                <span class="st-hist-label">{entry.label}<small>{entry.plays} plays</small></span>
                <span class="st-hist-bar"><i style={`width:${barWidth(entry.ms, maxOutput)}`}></i></span>
                <span class="st-hist-count">{humanDuration(entry.ms)}</span>
              </div>
            {/each}
            <p class="st-note">{stats.outputs.typeCoverage} plays carried output information.</p>
          {/if}

          <div class="st-subhead"><span>Most-used names</span></div>
          {#if stats.outputs.names.length === 0}
            <p class="st-empty">No named headphones or speakers yet.</p>
          {:else}
            {#each stats.outputs.names as entry (entry.name)}
              <div class="st-line">
                <span class="st-line-main">
                  <span class="st-row-title">{entry.name}</span>
                  <span class="st-row-sub">{entry.type}</span>
                </span>
                <span class="st-row-value">{humanDuration(entry.ms)}</span>
              </div>
            {/each}
          {/if}

          <div class="st-subhead"><span>Top songs per output</span></div>
          {#if stats.outputs.topPerType.length === 0}
            <p class="st-empty">Nothing to compare yet.</p>
          {:else}
            {#each stats.outputs.topPerType as entry (entry.type)}
              <div class="st-output">
                <span class="st-output-head">{entry.label} · {humanDuration(entry.ms)}</span>
                {#each entry.songs as song (song.id)}
                  <button class="st-mini-song" onclick={(event) => openSong(song.track, event)}>
                    {song.title}<small>{song.plays}×</small>
                  </button>
                {/each}
              </div>
            {/each}
          {/if}
        </section>

        <!-- ---------------- context ---------------- -->
        <section class="settings-card st-card">
          <div class="sec-head">
            <h2 class="h2">Context</h2>
            <span class="mini-note">{stats.context.coverage} with context</span>
          </div>
          <div class="st-subhead"><span>Playlists by minutes</span></div>
          {#if stats.context.playlists.length === 0}
            <p class="st-empty">No playlist plays recorded.</p>
          {:else}
            <StatsTopList items={stats.context.playlists} onpick={openPlaylist} />
          {/if}

          <div class="st-subhead"><span>Albums by minutes</span></div>
          {#if stats.context.albums.length === 0}
            <p class="st-empty">No album-started plays recorded.</p>
          {:else}
            <StatsTopList items={stats.context.albums} onpick={openAlbum} />
          {/if}

          <div class="st-subhead"><span>How listening starts</span></div>
          {#if stats.context.starts.length === 0}
            <p class="st-empty">No context information on these plays.</p>
          {:else}
            {#each stats.context.starts as entry (entry.label)}
              <div class="st-hist-row">
                <span class="st-hist-label">{entry.label}<small>{entry.plays} plays</small></span>
                <span class="st-hist-bar"><i style={`width:${barWidth(entry.ms, maxStart)}`}></i></span>
                <span class="st-hist-count">{humanDuration(entry.ms)}</span>
              </div>
            {/each}
          {/if}
        </section>
      {:else}
        <!-- ---------------- attention ---------------- -->
        <section class="settings-card st-card">
          <div class="sec-head">
            <h2 class="h2">Attention</h2>
            <span class="mini-note">{stats.attention.coverage} {plural(stats.attention.coverage, 'play')} with screen info</span>
          </div>
          {#if stats.attention.coveredMs === 0}
            <p class="st-empty">No play carried foreground or screen-off time.</p>
          {:else}
            <div class="st-split st-attention">
              <i style={`width:${barWidth(stats.attention.foregroundMs, stats.attention.coveredMs)}`}></i>
              <i style={`width:${barWidth(stats.attention.backgroundMs, stats.attention.coveredMs)}`}></i>
              <i style={`width:${barWidth(stats.attention.screenOffMs, stats.attention.coveredMs)}`}></i>
            </div>
            <div class="st-legend">
              <span><i class="st-dot"></i>App open {humanDuration(stats.attention.foregroundMs)}</span>
              <span><i class="st-dot faint"></i>Background {humanDuration(stats.attention.backgroundMs)}</span>
              <span><i class="st-dot dim"></i>Screen off {humanDuration(stats.attention.screenOffMs)}</span>
            </div>
          {/if}

          <div class="st-subhead"><span>Read along</span><span class="mini-note">{humanDuration(stats.attention.totalLyricsMs)} of lyrics</span></div>
          {#if stats.attention.lyrics.length === 0}
            <p class="st-empty">No lyrics were open while playing.</p>
          {:else}
            <StatsTopList
              items={stats.attention.lyrics}
              onpick={(item, event) => openSong(item.track, event)}
            />
          {/if}

          <div class="st-subhead"><span>Falling asleep</span></div>
          {#if stats.attention.sleep.plays === 0}
            <p class="st-empty">The sleep timer ended no plays in this period.</p>
          {:else}
            <p class="st-note">
              {stats.attention.sleep.plays} {plural(stats.attention.sleep.plays, 'play')} across
              {stats.attention.sleep.nights} {plural(stats.attention.sleep.nights, 'night')}.
              {#if stats.attention.sleep.top}
                Most often to {stats.attention.sleep.top.title}.
              {/if}
            </p>
          {/if}
        </section>

        <!-- ---------------- habits + ratings ---------------- -->
        <section class="settings-card st-card">
          <div class="sec-head">
            <h2 class="h2">Habits</h2>
            <span class="mini-note">{stats.habits.speedCount} with speed · {stats.habits.crossfadeCount} with crossfade</span>
          </div>
          <div class="st-grid">
            <div class="st-kpi">
              <span class="st-kpi-label">Above 1×</span>
              <span class="st-kpi-value">{humanDuration(stats.habits.fastMs)}</span>
              <span class="st-kpi-note">average {stats.habits.speedAvg.toFixed(2)}×</span>
            </div>
            <div class="st-kpi">
              <span class="st-kpi-label">Crossfade</span>
              <span class="st-kpi-value">{stats.habits.crossfadePlays}</span>
              <span class="st-kpi-note">{humanDuration(stats.habits.crossfadeMs)} blended</span>
            </div>
          </div>

          <div class="st-subhead">
            <span>What earns a star</span>
            <span class="mini-note">{stats.habits.stars.count} {plural(stats.habits.stars.count, 'star')}</span>
          </div>
          {#if stats.habits.stars.count === 0}
            <p class="st-empty">No song was starred while playing in this period.</p>
          {:else}
            <p class="st-note">
              On average a star came after {stats.habits.stars.avgPlaysBefore.toFixed(1)}
              {plural(Math.round(stats.habits.stars.avgPlaysBefore), 'play')} and
              {stats.habits.stars.avgMinutesBefore.toFixed(0)} minutes of that song.
            </p>
            {#each stats.habits.stars.songs as entry (entry.at + entry.title)}
              <div class="st-line">
                <span class="st-line-main">
                  <span class="st-row-title">{entry.title}</span>
                  <span class="st-row-sub">{entry.artist}</span>
                </span>
                <span class="st-row-value">
                  {entry.plays} before
                  <small>{humanDuration(entry.ms)}</small>
                </span>
              </div>
            {/each}
          {/if}
        </section>
      {/if}
    </div>
  {/if}
</div>
