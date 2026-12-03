<script lang="ts">
  import { onMount, untrack } from 'svelte';
  import { Capacitor } from '@capacitor/core';
  import { ReplayPlayer } from '../native/player';
  import type { PlayEvent } from '../native/player';
  import { player } from '../stores/player.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import { groupByDay } from '../plays';
  import {
    clock,
    dateTimeLabel,
    humanDuration,
    isSkip,
    isStream,
    playTransition,
    plural,
    timeLabel,
  } from '../format';
  import Segmented from '../components/Segmented.svelte';
  import Icon from '../components/Icon.svelte';
  import Sheet from '../components/Sheet.svelte';

  type Filter = 'all' | 'streams' | 'skips';

  const FILTERS: { value: Filter; label: string }[] = [
    { value: 'all', label: 'All' },
    { value: 'streams', label: 'Streams' },
    { value: 'skips', label: 'Skips' },
  ];

  const PAGE = 100;

  let fetched = $state<PlayEvent[]>([]);
  let sessionPlays = $state<PlayEvent[]>([]);
  let loading = $state(false);
  let done = $state(false);
  let error = $state('');
  let filter = $state<Filter>('all');
  let expanded = $state<string | null>(null);
  let pendingScrobbles = $state(0);
  let exportText = $state('');
  let showExport = $state(false);
  let exporting = $state(false);

  let lastVersion = 0;
  $effect(() => {
    const version = player.playsVersion;
    if (version === lastVersion) return;
    lastVersion = version;
    const closed = untrack(() => player.currentPlay);
    if (closed && closed.end !== null) {
      const previous = untrack(() => sessionPlays);
      sessionPlays = [closed, ...previous.filter((p) => p.id !== closed.id)].slice(0, 60);
    }
  });

  const merged = $derived.by(() => {
    const map = new Map<string, PlayEvent>();
    for (const play of fetched) map.set(play.id, play);
    for (const play of sessionPlays) map.set(play.id, play);
    const current = player.currentPlay;
    if (current && current.end === null) map.set(current.id, current);
    return [...map.values()].sort((a, b) => (a.start < b.start ? 1 : a.start > b.start ? -1 : 0));
  });

  const filtered = $derived(
    merged.filter((play) => {
      if (filter === 'streams') return isStream(play);
      if (filter === 'skips') return isSkip(play);
      return true;
    }),
  );

  const groups = $derived(groupByDay(filtered));

  onMount(() => {
    void loadMore();
    void loadPending();
    const onScroll = () => {
      if (window.innerHeight + window.scrollY > document.documentElement.scrollHeight - 900) {
        void loadMore();
      }
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  });

  async function loadPending(): Promise<void> {
    try {
      const res = await ReplayPlayer.getScrobbleQueue();
      pendingScrobbles = res.pending;
    } catch {
      pendingScrobbles = 0;
    }
  }

  async function loadMore(): Promise<void> {
    if (loading || done) return;
    loading = true;
    error = '';
    try {
      const before = fetched.length ? fetched[fetched.length - 1].start : undefined;
      const res = await ReplayPlayer.getPlays({
        limit: PAGE,
        ...(before ? { beforeStart: before } : {}),
      });
      const plays = res.plays ?? [];
      const known = new Set(fetched.map((p) => p.id));
      fetched = [...fetched, ...plays.filter((p) => !known.has(p.id))];
      if (plays.length < PAGE) done = true;
    } catch (err) {
      error = friendlyError(err);
      done = true;
    } finally {
      loading = false;
    }
  }

  async function deletePlay(play: PlayEvent): Promise<void> {
    if (!confirm('Delete this play record? It cannot be undone.')) return;
    try {
      await ReplayPlayer.deletePlay({ id: play.id });
      fetched = fetched.filter((p) => p.id !== play.id);
      sessionPlays = sessionPlays.filter((p) => p.id !== play.id);
      expanded = null;
      toast.show('Record deleted');
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function clearAll(): Promise<void> {
    if (!confirm('Delete every play record on this device? This cannot be undone.')) return;
    try {
      await ReplayPlayer.clearPlays();
      fetched = [];
      sessionPlays = [];
      done = false;
      expanded = null;
      toast.show('Listening log cleared');
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function exportAll(): Promise<void> {
    if (exporting) return;
    exporting = true;
    try {
      const all: PlayEvent[] = [];
      const seen = new Set<string>();
      let before: string | undefined;
      for (let page = 0; page < 200; page++) {
        const res = await ReplayPlayer.getPlays({
          limit: 500,
          ...(before ? { beforeStart: before } : {}),
        });
        const plays = res.plays ?? [];
        if (!plays.length) break;
        for (const play of plays) {
          if (seen.has(play.id)) continue;
          seen.add(play.id);
          all.push(play);
        }
        if (plays.length < 500) break;
        const last = plays[plays.length - 1];
        if (!last.start || last.start === before) break;
        before = last.start;
      }
      all.sort((a, b) => (a.start < b.start ? 1 : a.start > b.start ? -1 : 0));
      const json = JSON.stringify(all, null, 2);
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
        toast.show(`Exported ${all.length} ${plural(all.length, 'record')}`);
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

<main class="screen log-screen">
  <div class="detail-nav">
    <button class="icon-btn small" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={17} />
    </button>
    <span>Listening log</span>
    <button class="icon-btn small end" aria-label="Export" onclick={exportAll} disabled={exporting}>
      <Icon name="download" size={16} />
    </button>
  </div>

  <header class="hero compact">
    <p class="kicker">
      {merged.length} {plural(merged.length, 'record')}
      {done ? 'on this device' : 'loaded'}
      {#if pendingScrobbles > 0} · {pendingScrobbles} pending {plural(pendingScrobbles, 'scrobble')}{/if}
    </p>
    <h1 class="hero-title">Every play.</h1>
    <p class="hero-line">
      Newest first, day by day. A play is a stream at 30 seconds; everything shorter is kept and
      marked as such.
    </p>
    <div class="hero-actions">
      <button class="btn ghost small" onclick={exportAll} disabled={exporting}>
        <Icon name="download" size={14} /> {exporting ? 'Collecting…' : 'Export JSON'}
      </button>
      <button class="text-btn danger" onclick={clearAll}>Clear all</button>
    </div>
  </header>

  <div class="page-body">
    <div class="log-toolbar">
      <Segmented options={FILTERS} value={filter} onchange={(value) => (filter = value)} />
      {#if pendingScrobbles > 0}
        <span class="pending-chip">{pendingScrobbles} scrobbles pending</span>
      {/if}
    </div>

    {#if error}
      <div class="error-box">
        {error}
        <button class="text-btn accent" onclick={() => { error = ''; done = false; void loadMore(); }}>
          Try again
        </button>
      </div>
    {/if}

    {#each groups as group (group.key)}
      <section class="log-day">
        <div class="log-day-head">
          <h2>{group.label}</h2>
          <span class="sec-meta">
            {group.plays.length} {plural(group.plays.length, 'play')} · {humanDuration(group.ms)} ·{' '}
            {group.streams} {plural(group.streams, 'stream')}
          </span>
        </div>

        {#each group.plays as play (play.id)}
          {@const active = expanded === play.id}
          {@const inProgress = play.end === null}
          <div class="log-row" class:now={inProgress}>
            <button class="log-main" onclick={() => (expanded = active ? null : play.id)}>
              <span class="log-top">
                <span class="log-time">{timeLabel(play.start)}</span>
                <span class="log-title">{play.track.title}</span>
                <span class="log-artist">{play.track.artist}</span>
                {#if inProgress}<span class="badge now-badge">now</span>{/if}
                <span class="log-chev"><Icon name={active ? 'chevronUp' : 'chevronDown'} size={14} /></span>
              </span>
              <span class="log-meta">
                <span class="log-duration">
                  {clock(play.msPlayed)} of {clock(play.track.durationMs)}
                </span>
                <span class="listen-bar" aria-hidden="true">
                  <span
                    style={`width:${Math.min(100, (play.msPlayed / Math.max(1, play.track.durationMs)) * 100).toFixed(1)}%`}
                  ></span>
                </span>
                <span class="badges">
                  <span class="badge" class:stream={isStream(play)}>{isStream(play) ? 'stream' : 'short'}</span>
                  <span class="badge">{playTransition(play)}</span>
                  {#if play.seeks > 0}<span class="badge">{play.seeks} {plural(play.seeks, 'seek')}</span>{/if}
                  {#if play.offline}<span class="badge offline">offline</span>{/if}
                  {#if play.localFromDownload}<span class="badge">download</span>{/if}
                  {#if play.shuffle}<span class="badge">shuffle</span>{/if}
                  {#if play.localScrobbled}<span class="badge">scrobbled</span>{/if}
                </span>
              </span>
            </button>

            {#if active}
              <div class="log-detail">
                <dl class="log-fields">
                  <div><dt>Started</dt><dd>{dateTimeLabel(play.start)}</dd></div>
                  <div><dt>Ended</dt><dd>{dateTimeLabel(play.end)}</dd></div>
                  <div><dt>Listened</dt><dd>{clock(play.msPlayed)} ({Math.round(play.msPlayed / 1000)} s)</dd></div>
                  <div><dt>Track length</dt><dd>{clock(play.track.durationMs)}</dd></div>
                  <div><dt>Started via</dt><dd>{play.reasonStart}</dd></div>
                  <div><dt>Ended via</dt><dd>{play.reasonEnd ?? 'still playing'}</dd></div>
                  <div><dt>Seeks</dt><dd>{play.seeks}</dd></div>
                  <div><dt>Offline</dt><dd>{play.offline ? 'yes' : 'no'}</dd></div>
                  <div><dt>Shuffle</dt><dd>{play.shuffle ? 'yes' : 'no'}</dd></div>
                  <div><dt>From download</dt><dd>{play.localFromDownload ? 'yes' : 'no'}</dd></div>
                  <div><dt>Scrobbled</dt><dd>{play.localScrobbled ? 'yes' : 'no'}</dd></div>
                  <div><dt>Synced to Replay</dt><dd>{play.localSynced ? 'yes' : 'no'}</dd></div>
                  <div><dt>Device</dt><dd>{play.device}</dd></div>
                  <div><dt>Source</dt><dd>{play.source}</dd></div>
                  <div><dt>Player</dt><dd>{play.player}</dd></div>
                  <div><dt>Navidrome id</dt><dd class="mono">{play.track.navidromeId}</dd></div>
                  <div><dt>Album</dt><dd>{play.track.album}</dd></div>
                  <div><dt>Record id</dt><dd class="mono">{play.id}</dd></div>
                </dl>
                <p class="raw-label">Raw record — the EVENTS.md format</p>
                <pre class="raw-json">{JSON.stringify(play, null, 2)}</pre>
                {#if inProgress}
                  <p class="muted-line">This play is still open; it can be deleted once it ends.</p>
                {:else}
                  <button class="text-btn danger" onclick={() => deletePlay(play)}>
                    Delete this record
                  </button>
                {/if}
              </div>
            {/if}
          </div>
        {/each}
      </section>
    {/each}

    {#if filtered.length === 0 && !loading}
      <p class="muted-line">
        {#if filter === 'all'}
          No plays recorded yet. Play something and this page fills itself.
        {:else}
          No {filter} in the loaded records.
        {/if}
      </p>
    {/if}

    {#if loading}
      <div class="loading-row"><span class="spinner"></span> Loading more records…</div>
    {:else if done && filtered.length > 0}
      <p class="muted-line end-note">That's the beginning of the log.</p>
    {:else}
      <button class="btn ghost wide" onclick={loadMore}>Load more</button>
    {/if}
  </div>
</main>

<Sheet open={showExport} title="Export JSON" onclose={() => (showExport = false)}>
  <p class="muted-line">
    {exportText.length.toLocaleString()} characters. Copy this into a file — the browser cannot
    download files on this device.
  </p>
  <textarea class="export-area" readonly bind:value={exportText}></textarea>
  <button class="btn wide" onclick={copyExport}>Copy to clipboard</button>
</Sheet>
