<script lang="ts">
  import { onDestroy, onMount } from 'svelte';
  import { ReplayPlayer } from '../native/player';
  import type { EnergyContextStats, EnergyReport, EnergyStats, SyncStatus } from '../native/player';
  import { diagLines } from '../diag';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { friendlyError } from '../api/subsonic';
  import Segmented from '../components/Segmented.svelte';
  import Icon from '../components/Icon.svelte';

  let nativeLines = $state<string[]>([]);
  let js = $state<string[]>([]);
  let loading = $state(false);
  let nativeError = $state('');
  let energy = $state<EnergyReport | null>(null);
  let energyError = $state('');
  let energySel = $state('today');
  let copyFallback = $state<HTMLTextAreaElement | null>(null);
  let sync = $state<SyncStatus | null>(null);
  let syncBusy = $state(false);
  let removeSyncListener: (() => void) | undefined;

  const merged = $derived.by(() => {
    const all = [...nativeLines, ...js];
    return all.sort((a, b) => {
      const at = a.slice(0, 24);
      const bt = b.slice(0, 24);
      return at < bt ? 1 : at > bt ? -1 : 0;
    });
  });

  const energyOptions = $derived.by(() => {
    const options: { value: string; label: string }[] = [{ value: 'today', label: 'Today' }];
    const report = energy;
    if (!report) return options;
    const todayDate = report.today.date;
    const past = report.days
      .filter((day) => day.date && day.date !== todayDate)
      .sort((a, b) => (a.date < b.date ? 1 : a.date > b.date ? -1 : 0));
    for (const day of past) options.push({ value: day.date, label: dayLabel(day.date) });
    options.push({ value: 'session', label: 'This session' });
    return options;
  });

  const selected = $derived.by<EnergyStats | null>(() => {
    const report = energy;
    if (!report) return null;
    if (energySel === 'session') return report.session;
    if (energySel === 'today') return report.today;
    return report.days.find((day) => day.date === energySel) ?? report.today;
  });

  const periodLabel = $derived.by(() => {
    if (energySel === 'session') return 'this session';
    if (energySel === 'today') return 'today';
    return dayLabel(energySel);
  });

  const contextRows = $derived.by<EnergyContextStats[]>(() => {
    const stats = selected;
    if (!stats) return [];
    return [...stats.contexts].sort((a, b) => b.cpuMs - a.cpuMs);
  });

  const maxContextCpu = $derived(Math.max(1, ...contextRows.map((row) => row.cpuMs)));

  const likelyCause = $derived.by(() => {
    const stats = selected;
    if (!stats) return 'No data yet.';
    if (stats.vizBgMs >= 10_000) {
      return `Visualizer analysis ran ${fmtDur(stats.vizBgMs)} in the background — that should be 0.`;
    }
    const top = contextRows[0];
    if (!top || top.cpuMs <= 0) return 'No CPU time recorded yet.';
    return `Most CPU was used in ${contextPhrase(top)} (${fmtDur(top.cpuMs)} CPU over ${fmtDur(top.wallMs)}).`;
  });

  onMount(() => {
    void refresh();
    void loadSync();
    ReplayPlayer.addListener('sync', (status) => {
      sync = status;
    })
      .then((handle) => {
        removeSyncListener = () => void handle.remove();
      })
      .catch(() => undefined);
  });

  onDestroy(() => {
    removeSyncListener?.();
  });

  async function loadSync(): Promise<void> {
    try {
      sync = await ReplayPlayer.getSyncStatus();
    } catch {
      sync = null;
    }
  }

  async function syncNow(): Promise<void> {
    if (syncBusy) return;
    syncBusy = true;
    try {
      sync = await ReplayPlayer.syncNow();
    } catch {
      await loadSync();
    } finally {
      syncBusy = false;
    }
  }

  async function retryRejected(): Promise<void> {
    if (syncBusy) return;
    syncBusy = true;
    try {
      sync = await ReplayPlayer.retryRejected();
    } catch {
      await loadSync();
    } finally {
      syncBusy = false;
    }
  }

  function syncTime(value: string | null): string {
    if (!value) return 'Never';
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
  }

  async function refresh(): Promise<void> {
    loading = true;
    nativeError = '';
    energyError = '';
    js = diagLines();
    try {
      const res = await ReplayPlayer.getDiagnostics();
      nativeLines = res.lines ?? [];
    } catch (err) {
      nativeLines = [];
      nativeError = friendlyError(err);
    }
    try {
      energy = await ReplayPlayer.getEnergyStats();
      if (
        energySel !== 'today' &&
        energySel !== 'session' &&
        !energy.days.some((day) => day.date === energySel)
      ) {
        energySel = 'today';
      }
    } catch (err) {
      energy = null;
      energyError = friendlyError(err);
    } finally {
      js = diagLines();
      loading = false;
    }
  }

  async function copyText(text: string): Promise<boolean> {
    if (!text) return false;
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      const area = copyFallback;
      if (!area) return false;
      area.value = text;
      area.select();
      try {
        const ok = document.execCommand('copy');
        area.value = '';
        return ok;
      } catch {
        area.value = '';
        return false;
      }
    }
  }

  async function copyAll(): Promise<void> {
    const text = merged.join('\n');
    if (!text) {
      toast.error('Nothing to copy yet.');
      return;
    }
    if (await copyText(text)) toast.show(`Copied ${merged.length} lines`);
    else toast.error('Could not copy — select the lines and copy them by hand.');
  }

  async function copyReport(): Promise<void> {
    const stats = selected;
    if (!stats) {
      toast.error('No battery data yet.');
      return;
    }
    if (await copyText(reportText(stats))) toast.show('Battery report copied');
    else toast.error('Could not copy — try again.');
  }

  async function resetEnergy(): Promise<void> {
    try {
      await ReplayPlayer.resetEnergyStats();
      energySel = 'today';
      await refresh();
      toast.show('Battery stats reset');
    } catch (err) {
      toast.error(friendlyError(err));
    }
  }

  async function clearAll(): Promise<void> {
    try {
      await ReplayPlayer.clearDiagnostics();
    } catch (err) {
      toast.error(friendlyError(err));
    }
    nativeLines = [];
    js = [];
    await refresh();
    toast.show('Diagnostics cleared');
  }

  function split(line: string): { time: string; rest: string } {
    return { time: line.slice(11, 23), rest: line.slice(24) };
  }

  function contextBase(id: EnergyContextStats['context']): string {
    return id === 'fg'
      ? 'Foreground'
      : id === 'bg-on'
        ? 'Background, screen on'
        : 'Background, screen off';
  }

  function contextLabel(row: EnergyContextStats): string {
    return `${contextBase(row.context)} · ${row.playing ? 'playing' : 'idle'}`;
  }

  function contextPhrase(row: EnergyContextStats): string {
    const where =
      row.context === 'fg'
        ? 'the foreground'
        : row.context === 'bg-on'
          ? 'the background with the screen on'
          : 'the background with the screen off';
    return `${where} while ${row.playing ? 'playing' : 'idle'}`;
  }

  function dayLabel(date: string): string {
    const parsed = new Date(`${date}T12:00:00`);
    if (Number.isNaN(parsed.getTime())) return date;
    const now = new Date();
    const today = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 12);
    const that = new Date(parsed.getFullYear(), parsed.getMonth(), parsed.getDate(), 12);
    const diff = Math.round((today.getTime() - that.getTime()) / 86_400_000);
    if (diff === 1) return 'Yesterday';
    return parsed.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric' });
  }

  function fmtDur(ms: number): string {
    const total = Math.round((Number.isFinite(ms) ? ms : 0) / 1000);
    if (total <= 0) return '0 m';
    if (total < 60) return `${total} s`;
    const h = Math.floor(total / 3600);
    const m = Math.floor((total % 3600) / 60);
    const s = total % 60;
    if (h > 0) return `${h} h ${m} m`;
    if (m < 10 && s > 0) return `${m} m ${s} s`;
    return `${m} m`;
  }

  function fmtBytes(bytes: number): string {
    const n = Math.max(0, Number.isFinite(bytes) ? bytes : 0);
    if (n < 1024) return `${Math.round(n)} B`;
    const units = ['KB', 'MB', 'GB', 'TB'];
    let value = n / 1024;
    let unit = 0;
    while (value >= 1024 && unit < units.length - 1) {
      value /= 1024;
      unit += 1;
    }
    return `${value >= 10 ? value.toFixed(0) : value.toFixed(1)} ${units[unit]}`;
  }

  function fmtPct(value: number): string {
    const n = Number.isFinite(value) ? Math.max(0, value) : 0;
    if (n === 0) return '0%';
    return `${n >= 10 ? n.toFixed(0) : n.toFixed(1)}%`;
  }

  function cpuPerHour(cpuMs: number, wallMs: number): string {
    if (wallMs <= 0) return '—';
    return `${fmtDur((cpuMs * 3_600_000) / wallMs)}/h`;
  }

  function avgFps(stats: EnergyStats): string {
    const visibleMs = stats.dotAnimMs + stats.dotSettledMs;
    if (visibleMs <= 0 || stats.dotFrames <= 0) return '—';
    return `${(stats.dotFrames / (visibleMs / 1000)).toFixed(1)} fps`;
  }

  function reportText(stats: EnergyStats): string {
    const lines = [
      `Battery report — ${periodLabel}`,
      `Battery dropped ${fmtPct(stats.batteryDrop)} while discharging; level ${
        stats.batteryLevel >= 0 ? `${stats.batteryLevel}%` : 'unknown'
      }${stats.charging ? ' (charging)' : ''}.`,
      `CPU ${fmtDur(stats.cpuMs)} · running ${fmtDur(stats.wallMs)} · playback ${fmtDur(stats.playbackMs)} (stream ${fmtDur(
        stats.playbackStreamMs,
      )}, local ${fmtDur(stats.playbackLocalMs)})`,
      `Likely cause: ${likelyCause}`,
      '',
      'By context',
    ];
    for (const row of contextRows) {
      lines.push(
        `${contextLabel(row)}: CPU ${fmtDur(row.cpuMs)}, running ${fmtDur(row.wallMs)}, ${fmtPct(
          row.batteryDrop,
        )} dropped, ${cpuPerHour(row.cpuMs, row.wallMs)}`,
      );
    }
    lines.push(
      '',
      `Visualizer: fg ${fmtDur(stats.vizFgMs)}, bg ${fmtDur(stats.vizBgMs)}, ${stats.vizFrames} frames (${stats.vizFgFrames} fg / ${stats.vizBgFrames} bg)`,
      `Dot animation: ${stats.dotFrames} frames, ${fmtDur(stats.dotAnimMs + stats.dotSettledMs)}, ${avgFps(stats)}`,
      `Lyrics overlay: ${fmtDur(stats.lyricsMs)}, ${stats.lyricsTicks} ticks`,
      `Downloads: ${fmtBytes(stats.downloadBytes)}, service ${fmtDur(stats.downloadServiceMs)}, wake/Wi-Fi lock ${fmtDur(stats.wakeDownloadMs)}`,
      `Streaming/other network: ${fmtBytes(stats.otherBytes)}`,
      `Playback wake lock: ${fmtDur(stats.wakeMediaMs)}`,
      `Charging time: ${fmtDur(stats.chargingMs)}`,
    );
    return lines.join('\n');
  }
</script>

<main class="screen active">
  <div class="screen-nav">
    <button class="iconbtn" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={22} />
    </button>
    <span class="nav-title">Diagnostics</span>
    <span class="nav-spacer"></span>
    <button class="iconbtn" aria-label="Refresh diagnostics" onclick={refresh} disabled={loading}>
      <Icon name="refresh" size={20} />
    </button>
  </div>

  <header class="shead">
    <span class="eyebrow">When something goes wrong</span>
    <h1 class="h1">What happened.</h1>
    <p class="sub">
      Native and browser lines merged by time, newest first. URLs lose their query string, so no
      password tokens are in here.
    </p>
  </header>

  <section class="settings-card replay-card" aria-label="Replay sync">
    <div class="energy-head">
      <div>
        <span class="eyebrow">Uploads to Replay</span>
        <h2 class="h2">Replay sync</h2>
      </div>
      <span class="mini-note">{sync?.waiting ?? 0} waiting</span>
    </div>
    <div class="setting-row">
      <span class="setting-name">Last sync</span>
      <span class="setting-value replay-last">{syncTime(sync?.lastSyncAt ?? null)}</span>
    </div>
    <div class="setting-row">
      <span class="setting-name">Waiting records</span>
      <span class="setting-value replay-waiting">{sync?.waiting ?? 0}</span>
    </div>
    <div class="setting-row">
      <span class="setting-name">Rejected</span>
      <span class="setting-value replay-rejected">{sync?.rejected ?? 0}</span>
    </div>
    {#if sync?.lastError}
      <div class="error-box replay-error">{sync.lastError}</div>
    {/if}
    <div class="text-actions">
      <button class="text-btn" onclick={syncNow} disabled={syncBusy}>
        <Icon name="refresh" size={15} /> Sync now
      </button>
      <button class="text-btn danger" onclick={retryRejected} disabled={syncBusy || !sync?.rejected}>
        Retry rejected
      </button>
    </div>
  </section>

  <section class="settings-card energy-card" aria-label="Battery">
    <div class="energy-head">
      <div>
        <span class="eyebrow">Where the energy goes</span>
        <h2 class="h2">Battery</h2>
      </div>
      {#if energy}
        <span class="mini-note">{energy.days.length} day{energy.days.length === 1 ? '' : 's'} kept</span>
      {/if}
    </div>
    <p class="setting-note">
      Android's battery page only shows totals. These are the app's own counters: CPU and running time by
      context, plus the visualizer, dot animation, lyrics, downloads, network and wake locks.
    </p>

    {#if energyOptions.length > 1}
      <Segmented
        options={energyOptions}
        value={energySel}
        onchange={(value) => (energySel = value)}
        label="Battery period"
      />
    {/if}

    {#if energyError}
      <div class="error-box">{energyError}</div>
    {/if}

    {#if selected}
      {@const s = selected}
      <div class="energy-stats">
        <div class="energy-stat">
          <span class="energy-value">{fmtPct(s.batteryDrop)}</span>
          <span class="energy-label">phone battery used while running</span>
        </div>
        <div class="energy-stat">
          <span class="energy-value">{fmtDur(s.cpuMs)}</span>
          <span class="energy-label">CPU time</span>
        </div>
        <div class="energy-stat">
          <span class="energy-value">{fmtDur(s.wallMs)}</span>
          <span class="energy-label">app running</span>
        </div>
        <div class="energy-stat">
          <span class="energy-value">{fmtDur(s.playbackMs)}</span>
          <span class="energy-label">playback</span>
        </div>
      </div>
      <p class="mini-note energy-battery-line">
        {s.batteryLevel >= 0 ? `Battery at ${s.batteryLevel}%` : 'Battery level unknown'}{s.charging
          ? ' · charging'
          : ''}{s.chargingMs > 0 ? ` · charged ${fmtDur(s.chargingMs)}` : ''}{s.playbackMs > 0
          ? ` · ${fmtDur(s.playbackStreamMs)} streaming, ${fmtDur(s.playbackLocalMs)} local`
          : ''}
      </p>

      <div class="sec-head energy-sec">
        <h3 class="h2">CPU by context</h3>
        <span class="mini-note">CPU per hour</span>
      </div>
      {#each contextRows as row (row.context + (row.playing ? ':play' : ':idle'))}
        <div class="energy-row">
          <div class="energy-row-head">
            <span class="energy-row-label">{contextLabel(row)}</span>
            <span class="mini-note">
              {fmtDur(row.cpuMs)} CPU · {fmtDur(row.wallMs)} running · {fmtPct(row.batteryDrop)}
            </span>
          </div>
          <div class="storage-bar energy-bar">
            <span style={`width: ${Math.round((row.cpuMs / maxContextCpu) * 100)}%`}></span>
          </div>
          <span class="mini-note">{cpuPerHour(row.cpuMs, row.wallMs)}</span>
        </div>
      {/each}

      <div class="setting-row">
        <span class="setting-name">Visualizer analysis</span>
        <span class="setting-value">
          {fmtDur(s.vizFgMs)} fg · {fmtDur(s.vizBgMs)} bg · {s.vizFrames.toLocaleString()} frames
          ({s.vizFgFrames.toLocaleString()} fg / {s.vizBgFrames.toLocaleString()} bg)
        </span>
      </div>
      <div class="setting-row">
        <span class="setting-name">Dot animation</span>
        <span class="setting-value">
          {s.dotFrames.toLocaleString()} frames · {fmtDur(s.dotAnimMs + s.dotSettledMs)} · {avgFps(s)}
        </span>
      </div>
      <div class="setting-row">
        <span class="setting-name">Lyrics overlay</span>
        <span class="setting-value">{fmtDur(s.lyricsMs)} · {s.lyricsTicks.toLocaleString()} ticks</span>
      </div>
      <div class="setting-row">
        <span class="setting-name">Downloads</span>
        <span class="setting-value">
          {fmtBytes(s.downloadBytes)} · service {fmtDur(s.downloadServiceMs)} · wake/Wi-Fi lock
          {fmtDur(s.wakeDownloadMs)}
        </span>
      </div>
      <div class="setting-row">
        <span class="setting-name">Streaming / other network</span>
        <span class="setting-value">{fmtBytes(s.otherBytes)}</span>
      </div>
      <div class="setting-row">
        <span class="setting-name">Playback wake lock</span>
        <span class="setting-value">{fmtDur(s.wakeMediaMs)}</span>
      </div>

      <p class="energy-cause">
        <span class="energy-cause-label">Likely cause.</span>
        {likelyCause}
      </p>
    {:else if !energyError}
      <div class="empty"><Icon name="log" size={24} /><p>No battery stats yet.</p></div>
    {/if}

    <div class="text-actions energy-actions">
      <button class="text-btn" onclick={copyReport} disabled={!selected}>
        <Icon name="copy" size={15} /> Copy report
      </button>
      <button class="text-btn danger" onclick={resetEnergy}>Reset</button>
    </div>
  </section>

  <section class="settings-card">
    <div class="setting-row">
      <span class="setting-name">Lines</span>
      <span class="setting-value">{merged.length} · {nativeLines.length} native · {js.length} web</span>
    </div>
    {#if nativeError}
      <div class="error-box">{nativeError}</div>
    {/if}
    {#if loading}
      <div class="loading-row"><span class="spinner"></span> Reading the log…</div>
    {:else if merged.length === 0}
      <div class="empty"><Icon name="log" size={24} /><p>Nothing logged yet.</p></div>
    {:else}
      <div class="diag-list" role="log" aria-label="Diagnostics lines">
        {#each merged as line, i (line + ':' + i)}
          {@const parts = split(line)}
          <div class="diag-line"><span class="diag-time">{parts.time}</span><span>{parts.rest}</span></div>
        {/each}
      </div>
    {/if}
    <div class="text-actions">
      <button class="text-btn" onclick={copyAll}><Icon name="copy" size={15} /> Copy all</button>
      <button class="text-btn danger" onclick={clearAll}>Clear</button>
    </div>
    <textarea class="diag-fallback" bind:this={copyFallback} readonly aria-hidden="true" tabindex="-1"></textarea>
  </section>
</main>
