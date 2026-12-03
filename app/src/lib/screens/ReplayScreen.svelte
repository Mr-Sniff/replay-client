<script lang="ts">
  import { onMount } from 'svelte';
  import type { PlayEvent } from '../native/player';
  import { auth } from '../stores/auth.svelte';
  import { ui } from '../stores/ui.svelte';
  import {
    hourHistogram,
    loadPlays,
    onThisDay,
    playsSince,
    replayLines,
    skipStats,
    sumMs,
    topAlbums,
    topArtists,
    topTracks,
    totalsOf,
    uniqueArtists,
  } from '../plays';
  import {
    clock,
    dayLabel,
    dayStart,
    humanDuration,
    humanDurationLong,
    monthStart,
    plural,
    timeLabel,
    weekStart,
  } from '../format';
  import Icon from '../components/Icon.svelte';

  let plays = $state<PlayEvent[]>([]);
  let loading = $state(true);

  const now = new Date();
  const today = $derived(totalsOf(playsSince(plays, dayStart(now))));
  const week = $derived(totalsOf(playsSince(plays, weekStart(now))));
  const monthPlays = $derived(playsSince(plays, monthStart(now)));
  const month = $derived(totalsOf(monthPlays));
  const all = $derived(totalsOf(plays));

  const songs = $derived(topTracks(monthPlays, 5));
  const artists = $derived(topArtists(monthPlays, 5));
  const albums = $derived(topAlbums(monthPlays, 5));
  const skip = $derived(skipStats(monthPlays));
  const hours = $derived(hourHistogram(monthPlays));
  const hourMax = $derived(Math.max(1, ...hours));
  const lines = $derived(replayLines(plays, now));
  const oldPlays = $derived(onThisDay(plays, now));
  const variety = $derived(uniqueArtists(monthPlays));
  const shortPlays = $derived(month.plays - month.streams);

  onMount(() => {
    void load();
  });

  async function load(): Promise<void> {
    loading = true;
    if (!auth.session) {
      loading = false;
      return;
    }
    plays = await loadPlays(5000);
    loading = false;
  }

  function barHeight(count: number): string {
    return `${count === 0 ? 2 : Math.max(4, (count / hourMax) * 100)}%`;
  }
</script>

<main class="screen">
  <header class="hero replay-hero">
    <p class="kicker">Replay · local listening log</p>
    <h1 class="hero-title">Listening.</h1>
    <div class="big-metric">
      <span class="hero-num">{humanDuration(month.ms)}</span>
      <span class="hero-label">this month</span>
    </div>
    <p class="hero-line">
      {month.plays} {plural(month.plays, 'play')} · {month.streams} {plural(month.streams, 'stream')} ·{' '}
      {variety} {plural(variety, 'artist')}. <b>One accent, one listener.</b>
    </p>
    <div class="hero-actions">
      <button class="btn ghost" onclick={() => ui.openLog()}>
        <Icon name="log" size={15} /> Listening log
      </button>
      <button class="text-btn" onclick={load} disabled={loading}>
        {loading ? 'Counting…' : 'Refresh'}
      </button>
    </div>
    <p class="note-line">
      Local only for now — the Replay server integration (stories and Moments) arrives in a later
      version. Everything here is computed from the plays on this device.
    </p>
  </header>

  <div class="page-body">
    {#if loading}
      <div class="loading-row"><span class="spinner"></span> Adding it all up…</div>
    {/if}

    <section class="stats-grid">
      <div class="stat">
        <span class="stat-value">{humanDuration(today.ms)}</span>
        <span class="stat-label">Today · {today.plays} {plural(today.plays, 'play')}</span>
      </div>
      <div class="stat">
        <span class="stat-value">{humanDuration(week.ms)}</span>
        <span class="stat-label">This week · {week.plays} {plural(week.plays, 'play')}</span>
      </div>
      <div class="stat">
        <span class="stat-value">{humanDuration(month.ms)}</span>
        <span class="stat-label">This month · {month.plays} {plural(month.plays, 'play')}</span>
      </div>
      <div class="stat">
        <span class="stat-value">{humanDuration(all.ms)}</span>
        <span class="stat-label">All time · {all.plays} {plural(all.plays, 'play')}</span>
      </div>
    </section>

    <section class="split-stats">
      <div class="stat wide">
        <span class="stat-value">{month.streams}</span>
        <span class="stat-label">
          streams this month
          <em>Plays of 30 seconds or more. {shortPlays} {plural(shortPlays, 'play')} fell short.</em>
        </span>
      </div>
      <div class="stat wide">
        <span class="stat-value">
          {skip.finished ? `${Math.round(skip.rate * 100)}%` : '—'}
        </span>
        <span class="stat-label">
          skip rate
          <em>{skip.skips} of {skip.finished} finished plays were skipped early.</em>
        </span>
      </div>
    </section>

    <div class="obs-list">
      {#each lines as line (line)}
        <p class="obs-line">{line}</p>
      {/each}
    </div>

    {#if monthPlays.length === 0}
      <p class="muted-line">
        Nothing this month yet. Play an album, then come back — the numbers keep their own records.
      </p>
    {:else}
      <section class="section">
        <div class="sec-head">
          <h2>Top songs</h2>
          <span class="sec-meta">By listening time · this month</span>
        </div>
        <div class="rank-list">
          {#each songs as entry, i (entry.id)}
            <div class="rank-row">
              <span class="rr-rank">{i + 1}</span>
              <span class="rr-main">
                <span class="rr-name">{entry.title}</span>
                <span class="rr-sub">{entry.sub} · {entry.plays} {plural(entry.plays, 'play')}</span>
              </span>
              <span class="rr-val">{humanDurationLong(entry.ms)}</span>
            </div>
          {/each}
        </div>
      </section>

      <section class="section split-lists">
        <div>
          <div class="sec-head"><h2>Artists</h2></div>
          <div class="rank-list">
            {#each artists as entry, i (entry.id)}
              <div class="rank-row">
                <span class="rr-rank">{i + 1}</span>
                <span class="rr-main">
                  <span class="rr-name">{entry.title}</span>
                  <span class="rr-sub">{entry.plays} {plural(entry.plays, 'play')}</span>
                </span>
                <span class="rr-val">{humanDuration(entry.ms)}</span>
              </div>
            {/each}
          </div>
        </div>
        <div>
          <div class="sec-head"><h2>Albums</h2></div>
          <div class="rank-list">
            {#each albums as entry, i (entry.id)}
              <div class="rank-row">
                <span class="rr-rank">{i + 1}</span>
                <span class="rr-main">
                  <span class="rr-name">{entry.title}</span>
                  <span class="rr-sub">{entry.sub}</span>
                </span>
                <span class="rr-val">{humanDuration(entry.ms)}</span>
              </div>
            {/each}
          </div>
        </div>
      </section>

      <section class="section">
        <div class="sec-head">
          <h2>By hour</h2>
          <span class="sec-meta">Plays this month</span>
        </div>
        <div class="hour-chart" role="img" aria-label="Plays by hour of day">
          {#each hours as count, h (h)}
            <div class="hour-col" title={`${String(h).padStart(2, '0')}:00 — ${count} ${plural(count, 'play')}`}>
              <div class="hour-bar" style={`height:${barHeight(count)}`}></div>
            </div>
          {/each}
        </div>
        <div class="hour-labels" aria-hidden="true">
          <span>00</span><span>06</span><span>12</span><span>18</span><span>23</span>
        </div>
      </section>
    {/if}

    <section class="section">
      <div class="sec-head">
        <h2>On this day</h2>
        <span class="sec-meta">From earlier months and years</span>
      </div>
      {#if oldPlays.length}
        <div class="track-list">
          {#each oldPlays as play (play.id)}
            <div class="old-row">
              <span class="old-date">{dayLabel(play.start)}</span>
              <span class="old-main">
                <span class="rr-name">{play.track.title}</span>
                <span class="rr-sub">{play.track.artist} · {timeLabel(play.start)}</span>
              </span>
              <span class="rr-val">{clock(play.msPlayed)}</span>
            </div>
          {/each}
        </div>
        <p class="muted-line end-note">
          {humanDuration(sumMs(oldPlays))} of listening on this date, across{' '}
          {oldPlays.length} {plural(oldPlays.length, 'play')}.
        </p>
      {:else}
        <p class="muted-line">Nothing from this day before. A new page, then.</p>
      {/if}
    </section>

    <button class="btn ghost wide" onclick={() => ui.openLog()}>
      <Icon name="log" size={15} /> Open the full listening log
    </button>
  </div>
</main>
