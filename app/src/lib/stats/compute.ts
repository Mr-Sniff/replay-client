/**
 * Every number on the on-device Stats screen, computed from this device's play records.
 *
 * Follows ../replay-tracker/EVENTS.md and STATS.md: real listening time (`msPlayed`), Spotify-style
 * streams (≥ 30 s), the v2 skip rule, completion from `endPositionMs` (falling back to
 * `msPlayed × speed`) and local time of day from `tzOffsetMin` when it is there. Every v2 stat only
 * uses the records that carry the field it needs and reports that coverage.
 *
 * Pure functions: no stores, no DOM. `statsFor` memoises by period, records revision and length so
 * switching periods on a log with tens of thousands of records stays instant.
 */

import type { PlayEvent, TrackArtist } from '../native/player';

export type StatsPeriod = 'week' | 'month' | 'year' | 'all';

export interface TopItem {
  /** Grouping key (stable across title changes only when a Navidrome id is present). */
  id: string;
  /** Navidrome id for pages, when the record carries one. */
  navId?: string;
  title: string;
  sub: string;
  ms: number;
  plays: number;
  streams: number;
  /** A representative track, for the song action sheet. */
  track?: PlayEvent['track'];
}

export interface OutputSong extends TopItem {}

export interface Stats {
  period: StatsPeriod;
  from: string | null;
  generatedAt: string;
  totalPlays: number;
  overview: {
    ms: number;
    plays: number;
    streams: number;
    shorts: number;
    songs: TopItem[];
    artists: TopItem[];
    albums: TopItem[];
    /** [Monday..Sunday][0..23] in real milliseconds, local time. */
    heatmap: number[][];
    heatmapMax: number;
    busiest: { weekday: number; hour: number } | null;
  };
  skips: {
    skips: number;
    closed: number;
    rate: number;
    trend: {
      earlier: number;
      later: number;
      delta: number;
      earlierClosed: number;
      laterClosed: number;
    };
    histogram: { label: string; hint: string; count: number }[];
    mostSkipped: { item: TopItem; skips: number; closed: number; rate: number }[];
    alwaysFinished: TopItem[];
    shuffle: { skips: number; closed: number; rate: number };
    inOrder: { skips: number; closed: number; rate: number };
  };
  completion: {
    average: number;
    counted: number;
    albumsFinished: { album: string; artist: string; tracks: number; at: string }[];
    albumCoverage: number;
    scrubbed: { item: TopItem; seeks: number; fwdMs: number; backMs: number }[];
    backMs: number;
    coverage: number;
  };
  sessions: {
    count: number;
    averageMs: number;
    longestMs: number;
    averageSongs: number;
    starts: { label: string; count: number }[];
  };
  discovery: {
    newSongs: number;
    newArtists: number;
    repeated: { item: TopItem; day: string; plays: number }[];
    comebacks: { item: TopItem; gapDays: number; at: string }[];
    coverage: number;
  };
  offline: {
    ms: number;
    offlineMs: number;
    share: number;
    downloadedMs: number;
    streamedMs: number;
    networks: { label: string; ms: number; plays: number }[];
    networkCoverage: number;
    stallMs: number;
    stallPlays: number;
    stallsByNetwork: { label: string; ms: number }[];
    formats: {
      label: string;
      codec: string;
      ms: number;
      plays: number;
      avgBitrate: number | null;
      transcoded: number;
    }[];
    formatCoverage: number;
  };
  outputs: {
    types: { label: string; ms: number; plays: number }[];
    typeCoverage: number;
    names: { name: string; type: string; ms: number }[];
    topPerType: { type: string; label: string; ms: number; songs: OutputSong[] }[];
  };
  attention: {
    foregroundMs: number;
    backgroundMs: number;
    screenOffMs: number;
    coveredMs: number;
    lyrics: TopItem[];
    totalLyricsMs: number;
    sleep: { nights: number; plays: number; top: TopItem | null };
    coverage: number;
  };
  context: {
    playlists: TopItem[];
    albums: TopItem[];
    starts: { label: string; ms: number; plays: number }[];
    coverage: number;
  };
  habits: {
    fastMs: number;
    speedAvg: number;
    speedCount: number;
    crossfadePlays: number;
    crossfadeMs: number;
    crossfadeCount: number;
    stars: {
      count: number;
      avgPlaysBefore: number;
      avgMinutesBefore: number;
      songs: { title: string; artist: string; plays: number; ms: number; at: string }[];
    };
  };
}

const DAY = 86_400_000;
const SESSION_GAP_MS = 15 * 60_000;

export function periodStart(period: StatsPeriod, now = new Date()): Date | null {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  switch (period) {
    case 'week': {
      const dow = (d.getDay() + 6) % 7;
      d.setDate(d.getDate() - dow);
      return d;
    }
    case 'month':
      return new Date(d.getFullYear(), d.getMonth(), 1);
    case 'year':
      return new Date(d.getFullYear(), 0, 1);
    case 'all':
      return null;
  }
}

function msOf(p: PlayEvent): number {
  return Math.max(0, p.msPlayed || 0);
}

function timeOf(p: PlayEvent): number {
  return Date.parse(p.start);
}

function isStream(p: PlayEvent): boolean {
  return msOf(p) >= 30_000;
}

/** EVENTS.md: fwd/back ending under 90% of the song is a skip; sleep/pause endings never are. */
export function isSkipEvent(p: PlayEvent): boolean {
  if (p.end === null) return false;
  if (p.reasonEnd !== 'fwdbtn' && p.reasonEnd !== 'backbtn') return false;
  const duration = p.track.durationMs || 0;
  if (duration <= 0) return false;
  if (typeof p.endPositionMs === 'number') return p.endPositionMs < duration * 0.9;
  return msOf(p) < duration * 0.9;
}

/** 0..1 of the song heard; endPositionMs first, then msPlayed × speed as EVENTS.md says. */
function completionOf(p: PlayEvent): number | null {
  const duration = p.track.durationMs || 0;
  if (p.end === null || duration <= 0) return null;
  const position =
    typeof p.endPositionMs === 'number' ? p.endPositionMs : msOf(p) * (p.speed ?? 1);
  return Math.max(0, Math.min(1, position / duration));
}

function endPositionOf(p: PlayEvent): number {
  const duration = p.track.durationMs || 0;
  if (duration <= 0) return 0;
  return typeof p.endPositionMs === 'number' ? p.endPositionMs : msOf(p) * (p.speed ?? 1);
}

function localParts(p: PlayEvent): { weekday: number; hour: number; dayKey: string } {
  const utc = new Date(p.start);
  if (Number.isNaN(utc.getTime())) return { weekday: 0, hour: 0, dayKey: '' };
  if (typeof p.tzOffsetMin === 'number') {
    const local = new Date(utc.getTime() + p.tzOffsetMin * 60_000);
    return {
      weekday: (local.getUTCDay() + 6) % 7,
      hour: local.getUTCHours(),
      dayKey: `${local.getUTCFullYear()}-${local.getUTCMonth() + 1}-${local.getUTCDate()}`,
    };
  }
  return {
    weekday: (utc.getDay() + 6) % 7,
    hour: utc.getHours(),
    dayKey: `${utc.getFullYear()}-${utc.getMonth() + 1}-${utc.getDate()}`,
  };
}

function songKey(p: PlayEvent): string {
  return p.track.navidromeId || `${p.track.title}::${p.track.artist}`;
}

export function normName(name: string): string {
  return name.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** Separators that always split a display string into credited artists. */
const ALWAYS_ARTIST_SPLIT =
  /\s*•\s*|;|\s+\/\s+|\s+feat\.?\s+|\s+ft\.?\s+|\s+featuring\s+|\s+with\s+|\s+x\s+/i;

/** Ambiguous separators: only split when the first part is seen as a standalone artist. */
const AMBIGUOUS_ARTIST_SPLIT = [', ', ' & '];

function splitAlways(artist: string): string[] {
  return artist
    .split(ALWAYS_ARTIST_SPLIT)
    .map((part) => part.trim())
    .filter(Boolean);
}

function splitAmbiguous(part: string, known: Set<string>): string[] {
  for (const separator of AMBIGUOUS_ARTIST_SPLIT) {
    if (!part.includes(separator)) continue;
    const pieces = part
      .split(separator)
      .map((piece) => piece.trim())
      .filter(Boolean);
    if (pieces.length > 1 && known.has(normName(pieces[0]))) {
      return pieces.flatMap((piece) => splitAmbiguous(piece, known));
    }
  }
  return [part];
}

function namesFromArtist(artist: string | undefined, known: Set<string>): string[] {
  if (!artist) return [];
  return splitAlways(artist).flatMap((part) => splitAmbiguous(part, known));
}

/** Standalone names in these plays; ambiguous splits only fire when a first part is in here. */
export function knownArtistNames(plays: PlayEvent[]): Set<string> {
  const known = new Set<string>();
  for (const p of plays) {
    for (const artist of p.track.artists ?? []) {
      const key = normName(artist.name);
      if (key) known.add(key);
    }
    for (const name of splitAlways(p.track.artist ?? '')) {
      const key = normName(name);
      if (key) known.add(key);
    }
  }
  return known;
}

/** Every artist credited on a play: the listed `artists`, or the display string split up. */
export function playArtists(p: PlayEvent, known: Set<string>): TrackArtist[] {
  const listed = (p.track.artists ?? []).filter((artist) => artist.name?.trim());
  const source: TrackArtist[] = listed.length
    ? listed.map((artist) => ({ id: artist.id, name: artist.name.trim() }))
    : namesFromArtist(p.track.artist, known).map((name) => ({ name }));
  const seen = new Set<string>();
  const result: TrackArtist[] = [];
  for (const artist of source) {
    const key = normName(artist.name);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    result.push({ id: artist.id, name: artist.name.trim() });
  }
  return result;
}

function addArtist(map: Map<string, TopItem>, artist: TrackArtist, p: PlayEvent): void {
  const key = normName(artist.name);
  addTop(map, key, artist.name.trim(), '', p, artist.id);
  const entry = map.get(key);
  if (entry && artist.id && !entry.navId) entry.navId = artist.id;
}

function albumKey(p: PlayEvent): string {
  return p.track.albumId || `${p.track.album}::${p.track.artist}`;
}

function addTop(
  map: Map<string, TopItem>,
  key: string,
  title: string,
  sub: string,
  p: PlayEvent,
  navId?: string,
  withTrack = false,
): void {
  if (!key) return;
  let entry = map.get(key);
  if (!entry) {
    entry = {
      id: key,
      navId: navId || undefined,
      title: title || 'Unknown',
      sub,
      ms: 0,
      plays: 0,
      streams: 0,
      track: withTrack ? p.track : undefined,
    };
    map.set(key, entry);
  }
  entry.ms += msOf(p);
  entry.plays += 1;
  if (isStream(p)) entry.streams += 1;
}

function top(map: Map<string, TopItem>, limit: number, by: 'ms' | 'plays' = 'ms'): TopItem[] {
  return [...map.values()]
    .sort((a, b) => b[by] - a[by] || b.ms - a.ms || b.plays - a.plays)
    .slice(0, limit);
}

function rate(part: number, whole: number): number {
  return whole > 0 ? part / whole : 0;
}

function pushCount(map: Map<string, number>, key: string, by = 1): void {
  map.set(key, (map.get(key) ?? 0) + by);
}

const NETWORK_LABEL: Record<string, string> = {
  wifi: 'Wi-Fi',
  cellular: 'Mobile data',
  ethernet: 'Ethernet',
  none: 'No network',
};

const OUTPUT_LABEL: Record<string, string> = {
  speaker: 'Phone speaker',
  wired: 'Wired headphones',
  bluetooth: 'Bluetooth',
  usb: 'USB',
  cast: 'Cast',
  car: 'Car',
  other: 'Other output',
};

const REASON_START_LABEL: Record<string, string> = {
  trackdone: 'Autoplay continued',
  fwdbtn: 'Pressed next',
  backbtn: 'Pressed back',
  clickrow: 'Picked a song',
  appload: 'Resumed the app',
  remote: 'Remote control',
  unknown: 'Unknown',
};

const CONTEXT_LABEL: Record<string, string> = {
  album: 'Album',
  playlist: 'Playlist',
  artist: 'Artist',
  search: 'Search',
  queue: 'Queue',
  radio: 'Radio',
  library: 'Library',
  home: 'Home',
  unknown: 'Unknown',
};

/**
 * Build every stat for `period` from the device's records. `now` is injectable so the screen and
 * tests agree on the boundary of "this week".
 */
export function computeStats(
  records: PlayEvent[],
  period: StatsPeriod,
  now = new Date(),
): Stats {
  const since = periodStart(period, now);
  const sinceMs = since ? since.getTime() : -Infinity;

  // Closed records with a parseable start, inside the period, oldest first for the sequential
  // stats. One array avoids re-filtering on every section.
  const plays: PlayEvent[] = [];
  const allClosed: PlayEvent[] = [];
  for (const p of records) {
    if (p.end === null) continue;
    const t = timeOf(p);
    if (Number.isNaN(t)) continue;
    allClosed.push(p);
    if (t >= sinceMs) plays.push(p);
  }
  plays.sort((a, b) => timeOf(a) - timeOf(b));

  const overviewSongs = new Map<string, TopItem>();
  const overviewArtists = new Map<string, TopItem>();
  const overviewAlbums = new Map<string, TopItem>();
  const overviewKnownArtists = knownArtistNames(plays);
  const heatmap: number[][] = Array.from({ length: 7 }, () => new Array<number>(24).fill(0));

  const skipSongs = new Map<string, { item: TopItem; skips: number; closed: number }>();
  const histogram = [0, 0, 0, 0];
  const shuffleRate = { skips: 0, closed: 0 };
  const orderRate = { skips: 0, closed: 0 };
  let skipCount = 0;
  let earlierSkips = 0;
  let earlierClosed = 0;
  let laterSkips = 0;
  let laterClosed = 0;

  const completionSongs = new Map<
    string,
    { item: TopItem; seeks: number; fwdMs: number; backMs: number }
  >();
  let completionSum = 0;
  let completionCount = 0;
  let backMsTotal = 0;
  let albumPlayCount = 0;

  const discoveryRepeats = new Map<string, { item: TopItem; day: string; plays: number }>();
  const daySongCounts = new Map<string, { item: TopItem; day: string; count: number; at: string }>();

  let offlineMs = 0;
  let downloadedMs = 0;
  const networks = new Map<string, { ms: number; plays: number }>();
  let networkCoverage = 0;
  let stallMs = 0;
  let stallPlays = 0;
  const stallsByNetwork = new Map<string, number>();
  const formats = new Map<
    string,
    { codec: string; ms: number; plays: number; bitrateSum: number; bitrateCount: number; transcoded: number }
  >();
  let formatCoverage = 0;

  const outputTypes = new Map<string, { ms: number; plays: number }>();
  const outputNames = new Map<string, { name: string; type: string; ms: number }>();
  const outputSongs = new Map<string, Map<string, TopItem>>();
  let outputCoverage = 0;

  let foregroundMs = 0;
  let screenOffMs = 0;
  let attentionMs = 0;
  let attentionCoverage = 0;
  const lyricsSongs = new Map<string, TopItem>();
  let totalLyricsMs = 0;
  const sleepNights = new Set<string>();
  const sleepSongs = new Map<string, TopItem>();
  let sleepPlays = 0;

  const contextPlaylists = new Map<string, TopItem>();
  const contextAlbums = new Map<string, TopItem>();
  const contextTypes = new Map<string, { ms: number; plays: number }>();
  let contextCoverage = 0;

  let fastMs = 0;
  let speedSum = 0;
  let speedCount = 0;
  let crossfadePlays = 0;
  let crossfadeMsTotal = 0;
  let crossfadeCount = 0;

  let totalMs = 0;
  let streams = 0;
  let shortPlays = 0;
  const rangeStart = sinceMs === -Infinity ? (plays.length ? timeOf(plays[0]) : now.getTime()) : sinceMs;
  const midpoint = rangeStart + (now.getTime() - rangeStart) / 2;

  for (const p of plays) {
    const ms = msOf(p);
    const t = timeOf(p);
    totalMs += ms;
    if (isStream(p)) streams++;
    else shortPlays++;

    addTop(overviewSongs, songKey(p), p.track.title, p.track.artist, p, p.track.navidromeId, true);
    for (const artist of playArtists(p, overviewKnownArtists)) addArtist(overviewArtists, artist, p);
    addTop(overviewAlbums, albumKey(p), p.track.album || 'Unknown album', p.track.artist, p, p.track.albumId);

    const local = localParts(p);
    if (local.dayKey) heatmap[local.weekday][local.hour] += ms;

    // ---- skips ----
    const skip = isSkipEvent(p);
    const songSkips = skipSongs.get(songKey(p));
    if (!songSkips) {
      skipSongs.set(songKey(p), {
        item: {
          id: songKey(p),
          navId: p.track.navidromeId || undefined,
          title: p.track.title,
          sub: p.track.artist,
          ms,
          plays: 1,
          streams: 0,
          track: p.track,
        },
        skips: skip ? 1 : 0,
        closed: 1,
      });
    } else {
      songSkips.closed += 1;
      songSkips.item.plays += 1;
      songSkips.item.ms += ms;
      if (skip) songSkips.skips += 1;
    }
    if (p.shuffle) {
      shuffleRate.closed += 1;
      if (skip) shuffleRate.skips += 1;
    } else {
      orderRate.closed += 1;
      if (skip) orderRate.skips += 1;
    }
    if (t < midpoint) {
      earlierClosed += 1;
      if (skip) earlierSkips += 1;
    } else {
      laterClosed += 1;
      if (skip) laterSkips += 1;
    }
    if (skip) {
      skipCount += 1;
      const duration = p.track.durationMs || 0;
      const position = endPositionOf(p);
      if (position < 10_000) histogram[0] += 1;
      else if (duration > 0 && position < duration * 0.5) histogram[1] += 1;
      else if (duration > 0 && position < duration * 0.9) histogram[2] += 1;
      else histogram[3] += 1;
    }

    // ---- completion / seeking ----
    const completion = completionOf(p);
    if (completion !== null) {
      completionSum += completion;
      completionCount += 1;
    }
    if (typeof p.track.trackNumber === 'number') albumPlayCount += 1;
    if (p.seeks > 0 || p.seekMs) {
      let scrub = completionSongs.get(songKey(p));
      if (!scrub) {
        scrub = {
          item: {
            id: songKey(p),
            navId: p.track.navidromeId || undefined,
            title: p.track.title,
            sub: p.track.artist,
            ms: 0,
            plays: 0,
            streams: 0,
            track: p.track,
          },
          seeks: 0,
          fwdMs: 0,
          backMs: 0,
        };
        completionSongs.set(songKey(p), scrub);
      }
      scrub.seeks += p.seeks || 0;
      scrub.fwdMs += p.seekMs?.fwd ?? 0;
      scrub.backMs += p.seekMs?.back ?? 0;
      scrub.item.ms += ms;
      scrub.item.plays += 1;
      backMsTotal += p.seekMs?.back ?? 0;
    }

    // ---- repetition in the period ----
    if (local.dayKey) {
      const key = `${songKey(p)}|${local.dayKey}`;
      const entry = daySongCounts.get(key);
      if (entry) {
        entry.count += 1;
      } else {
        daySongCounts.set(key, {
          item: {
            id: songKey(p),
            navId: p.track.navidromeId || undefined,
            title: p.track.title,
            sub: p.track.artist,
            ms: 0,
            plays: 0,
            streams: 0,
            track: p.track,
          },
          day: local.dayKey,
          count: 1,
          at: p.start,
        });
      }
    }

    // ---- offline / network / format ----
    if (p.offline) offlineMs += ms;
    if (p.localFromDownload) downloadedMs += ms;
    if (p.network) {
      networkCoverage += 1;
      const label = NETWORK_LABEL[p.network] ?? p.network;
      const entry = networks.get(label) ?? { ms: 0, plays: 0 };
      entry.ms += ms;
      entry.plays += 1;
      networks.set(label, entry);
    }
    if (typeof p.stallMs === 'number') {
      if (p.stallMs > 0) stallPlays += 1;
      stallMs += p.stallMs;
      const label = p.network ? (NETWORK_LABEL[p.network] ?? p.network) : 'Unknown';
      stallsByNetwork.set(label, (stallsByNetwork.get(label) ?? 0) + p.stallMs);
    }
    if (p.format) {
      formatCoverage += 1;
      const codec = (p.format.codec || 'unknown').toLowerCase();
      const key = codec;
      const entry =
        formats.get(key) ??
        { codec, ms: 0, plays: 0, bitrateSum: 0, bitrateCount: 0, transcoded: 0 };
      entry.ms += ms;
      entry.plays += 1;
      if (typeof p.format.bitrateKbps === 'number') {
        entry.bitrateSum += p.format.bitrateKbps;
        entry.bitrateCount += 1;
      }
      if (p.format.transcoded) entry.transcoded += 1;
      formats.set(key, entry);
    }

    // ---- outputs ----
    if (p.output) {
      outputCoverage += 1;
      const type = p.output.type || 'other';
      const entry = outputTypes.get(type) ?? { ms: 0, plays: 0 };
      entry.ms += ms;
      entry.plays += 1;
      outputTypes.set(type, entry);
      if (p.output.name) {
        const named = outputNames.get(p.output.name) ?? {
          name: p.output.name,
          type,
          ms: 0,
        };
        named.ms += ms;
        outputNames.set(p.output.name, named);
      }
      let songs = outputSongs.get(type);
      if (!songs) {
        songs = new Map();
        outputSongs.set(type, songs);
      }
      addTop(songs, songKey(p), p.track.title, p.track.artist, p, p.track.navidromeId, true);
    }

    // ---- attention ----
    if (p.foregroundMs != null || p.screenOffMs != null) {
      attentionCoverage += 1;
      attentionMs += ms;
      foregroundMs += Math.min(ms, Math.max(0, p.foregroundMs ?? 0));
      screenOffMs += Math.min(ms, Math.max(0, p.screenOffMs ?? 0));
    }
    if (typeof p.lyricsMs === 'number' && p.lyricsMs > 0) {
      totalLyricsMs += p.lyricsMs;
      const entry = lyricsSongs.get(songKey(p));
      if (entry) {
        entry.ms += p.lyricsMs;
        entry.plays += 1;
      } else {
        lyricsSongs.set(songKey(p), {
          id: songKey(p),
          navId: p.track.navidromeId || undefined,
          title: p.track.title,
          sub: p.track.artist,
          ms: p.lyricsMs,
          plays: 1,
          streams: 0,
          track: p.track,
        });
      }
    }
    if (p.reasonEnd === 'sleeptimer') {
      sleepPlays += 1;
      if (local.dayKey) sleepNights.add(local.dayKey);
      const entry = sleepSongs.get(songKey(p));
      if (entry) entry.plays += 1;
      else
        sleepSongs.set(songKey(p), {
          id: songKey(p),
          navId: p.track.navidromeId || undefined,
          title: p.track.title,
          sub: p.track.artist,
          ms: 0,
          plays: 1,
          streams: 0,
          track: p.track,
        });
    }

    // ---- context ----
    const context = p.context;
    if (context) {
      contextCoverage += 1;
      const label = CONTEXT_LABEL[context.type] ?? context.type;
      const entry = contextTypes.get(label) ?? { ms: 0, plays: 0 };
      entry.ms += ms;
      entry.plays += 1;
      contextTypes.set(label, entry);
      if (context.type === 'playlist') {
        addTop(
          contextPlaylists,
          context.id || context.name || 'unknown-playlist',
          context.name || 'Unknown playlist',
          'Playlist',
          p,
          context.id,
        );
      } else if (context.type === 'album') {
        addTop(
          contextAlbums,
          context.id || context.name || 'unknown-album',
          context.name || p.track.album || 'Unknown album',
          p.track.artist,
          p,
          context.id,
        );
      }
    }

    // ---- habits ----
    if (typeof p.speed === 'number') {
      speedCount += 1;
      speedSum += p.speed;
      if (p.speed > 1.01) fastMs += ms;
    }
    if (typeof p.crossfadeMs === 'number') {
      crossfadeCount += 1;
      if (p.crossfadeMs > 0) {
        crossfadePlays += 1;
        crossfadeMsTotal += p.crossfadeMs;
      }
    }
  }

  // Repeated: 5+ plays of one song on one local day.
  for (const entry of daySongCounts.values()) {
    if (entry.count >= 5) {
      discoveryRepeats.set(`${entry.item.id}|${entry.day}`, {
        item: entry.item,
        day: entry.day,
        plays: entry.count,
      });
    }
  }

  // Both halves of the chosen period, for the skip trend.
  const trendEarlier = rate(earlierSkips, earlierClosed);
  const trendLater = rate(laterSkips, laterClosed);

  // ---- sessions ----
  interface Session {
    startMs: number;
    endMs: number;
    songs: number;
    startReason: string;
    device: string;
  }
  const sessions: Session[] = [];
  let session: Session | null = null;
  for (const p of plays) {
    const start = timeOf(p);
    const end = p.end ? Date.parse(p.end) : start + msOf(p);
    const device = p.deviceInfo?.id || p.device || 'this device';
    if (session && session.device === device && start - session.endMs < SESSION_GAP_MS) {
      session.endMs = Math.max(session.endMs, end);
      session.songs += 1;
    } else {
      if (session) sessions.push(session);
      session = { startMs: start, endMs: end, songs: 1, startReason: p.reasonStart, device };
    }
  }
  if (session) sessions.push(session);

  let sessionTotal = 0;
  let longest = 0;
  let songsTotal = 0;
  const sessionStarts = new Map<string, number>();
  for (const s of sessions) {
    const length = Math.max(0, s.endMs - s.startMs);
    sessionTotal += length;
    longest = Math.max(longest, length);
    songsTotal += s.songs;
    pushCount(sessionStarts, REASON_START_LABEL[s.startReason] ?? s.startReason);
  }

  // ---- discovery: first ever play of a song / artist ----
  const firstSong = new Map<string, number>();
  const firstArtist = new Map<string, number>();
  const allKnownArtists = knownArtistNames(allClosed);
  for (const p of allClosed) {
    const t = timeOf(p);
    const song = songKey(p);
    if (!firstSong.has(song) || t < (firstSong.get(song) ?? Infinity)) firstSong.set(song, t);
    for (const artist of playArtists(p, allKnownArtists)) {
      const key = normName(artist.name);
      if (key && (!firstArtist.has(key) || t < (firstArtist.get(key) ?? Infinity))) {
        firstArtist.set(key, t);
      }
    }
  }
  const newSongs = new Set<string>();
  const newArtists = new Set<string>();
  for (const p of plays) {
    const songAt = firstSong.get(songKey(p));
    if (songAt !== undefined && songAt >= sinceMs) newSongs.add(songKey(p));
    for (const artist of playArtists(p, allKnownArtists)) {
      const key = normName(artist.name);
      const artistAt = firstArtist.get(key);
      if (key && artistAt !== undefined && artistAt >= sinceMs) newArtists.add(key);
    }
  }

  // Combacks: a song in this period whose previous play was 6+ months earlier.
  const comebacks = new Map<string, { item: TopItem; gapDays: number; at: string }>();
  const lastPlayed = new Map<string, number>();
  for (const p of allClosed.sort((a, b) => timeOf(a) - timeOf(b))) {
    const t = timeOf(p);
    const key = songKey(p);
    const previous = lastPlayed.get(key);
    lastPlayed.set(key, t);
    if (t < sinceMs || previous === undefined) continue;
    const gap = Math.floor((t - previous) / DAY);
    if (gap < 180) continue;
    const existing = comebacks.get(key);
    if (!existing || gap > existing.gapDays) {
      comebacks.set(key, {
        item: {
          id: key,
          navId: p.track.navidromeId || undefined,
          title: p.track.title,
          sub: p.track.artist,
          ms: 0,
          plays: 0,
          streams: 0,
          track: p.track,
        },
        gapDays: gap,
        at: p.start,
      });
    }
  }

  // ---- albums finished in one sitting ----
  const albumMaxTrack = new Map<string, number>();
  for (const p of allClosed) {
    if (typeof p.track.trackNumber === 'number') {
      const album = p.track.albumId || p.track.album;
      albumMaxTrack.set(album, Math.max(albumMaxTrack.get(album) ?? 0, p.track.trackNumber));
    }
  }
  const albumsFinished: { album: string; artist: string; tracks: number; at: string }[] = [];
  interface AlbumRun {
    album: string;
    name: string;
    artist: string;
    at: string;
    lastNumber: number;
    endMs: number;
    count: number;
    lastReason: PlayEvent['reasonEnd'];
  }
  let run: AlbumRun | null = null;
  function finishRun(): void {
    const current = run;
    if (!current) return;
    const expected = Math.max(3, albumMaxTrack.get(current.album) ?? current.lastNumber);
    if (current.count === current.lastNumber && current.lastNumber >= expected && current.lastReason === 'trackdone') {
      albumsFinished.push({
        album: current.name,
        artist: current.artist,
        tracks: current.count,
        at: current.at,
      });
    }
    run = null;
  }
  for (const p of plays) {
    if (typeof p.track.trackNumber !== 'number') {
      finishRun();
      continue;
    }
    const album = p.track.albumId || p.track.album;
    const at = timeOf(p);
    if (
      run &&
      run.album === album &&
      p.track.trackNumber === run.lastNumber + 1 &&
      at - run.endMs < SESSION_GAP_MS
    ) {
      run.lastNumber = p.track.trackNumber;
      run.endMs = p.end ? Date.parse(p.end) : at + msOf(p);
      run.count += 1;
    } else {
      finishRun();
      if (p.track.trackNumber === 1) {
        run = {
          album,
          name: p.track.album || 'Unknown album',
          artist: p.track.artist,
          at: p.start,
          lastNumber: 1,
          endMs: p.end ? Date.parse(p.end) : at + msOf(p),
          count: 1,
          lastReason: p.reasonEnd,
        };
      }
    }
    if (run) run.lastReason = p.reasonEnd;
  }
  finishRun();

  // ---- ratings: plays and minutes heard before a star ----
  const groups = new Map<string, PlayEvent[]>();
  for (const p of allClosed) {
    const list = groups.get(songKey(p));
    if (list) list.push(p);
    else groups.set(songKey(p), [p]);
  }
  let starCount = 0;
  let playsBefore = 0;
  let msBefore = 0;
  const starSongs: { title: string; artist: string; plays: number; ms: number; at: string }[] = [];
  for (const list of groups.values()) {
    list.sort((a, b) => timeOf(a) - timeOf(b));
    let priorMs = 0;
    for (let i = 0; i < list.length; i++) {
      const p = list[i];
      const t = timeOf(p);
      if (p.starred === true && t >= sinceMs) {
        starCount += 1;
        playsBefore += i;
        msBefore += priorMs;
        starSongs.push({
          title: p.track.title,
          artist: p.track.artist,
          plays: i,
          ms: priorMs,
          at: p.start,
        });
      }
      priorMs += msOf(p);
    }
  }

  // ---- overview heat map summary ----
  let heatmapMax = 0;
  let busiest: { weekday: number; hour: number } | null = null;
  for (let day = 0; day < 7; day++) {
    for (let hour = 0; hour < 24; hour++) {
      const value = heatmap[day][hour];
      if (value > heatmapMax) {
        heatmapMax = value;
        busiest = { weekday: day, hour };
      }
    }
  }

  const outputsTop = [...outputTypes.entries()]
    .sort((a, b) => b[1].ms - a[1].ms)
    .slice(0, 5)
    .map(([type, value]) => ({
      type,
      label: OUTPUT_LABEL[type] ?? type,
      ms: value.ms,
      songs: outputSongs.has(type) ? top(outputSongs.get(type) as Map<string, TopItem>, 2, 'plays') : [],
    }));

  return {
    period,
    from: since ? since.toISOString() : null,
    generatedAt: now.toISOString(),
    totalPlays: plays.length,
    overview: {
      ms: totalMs,
      plays: plays.length,
      streams,
      shorts: shortPlays,
      songs: top(overviewSongs, 5),
      artists: top(overviewArtists, 5),
      albums: top(overviewAlbums, 5),
      heatmap,
      heatmapMax,
      busiest,
    },
    skips: {
      skips: skipCount,
      closed: plays.length,
      rate: rate(skipCount, plays.length),
      trend: {
        earlier: trendEarlier,
        later: trendLater,
        delta: trendLater - trendEarlier,
        earlierClosed,
        laterClosed,
      },
      histogram: [
        { label: 'First 10 s', hint: 'gone before the intro', count: histogram[0] },
        { label: '10 s – 50 %', hint: 'a fair try', count: histogram[1] },
        { label: '50 – 90 %', hint: 'almost, then not', count: histogram[2] },
        { label: 'Last 10 %', hint: 'so close', count: histogram[3] },
      ],
      mostSkipped: [...skipSongs.values()]
        .filter((entry) => entry.skips > 0)
        .sort((a, b) => b.skips - a.skips || b.closed - a.closed)
        .slice(0, 5)
        .map((entry) => ({
          item: entry.item,
          skips: entry.skips,
          closed: entry.closed,
          rate: rate(entry.skips, entry.closed),
        })),
      alwaysFinished: [...skipSongs.values()]
        .filter((entry) => entry.closed >= 2 && entry.skips === 0)
        .sort((a, b) => b.closed - a.closed)
        .slice(0, 5)
        .map((entry) => entry.item),
      shuffle: {
        skips: shuffleRate.skips,
        closed: shuffleRate.closed,
        rate: rate(shuffleRate.skips, shuffleRate.closed),
      },
      inOrder: {
        skips: orderRate.skips,
        closed: orderRate.closed,
        rate: rate(orderRate.skips, orderRate.closed),
      },
    },
    completion: {
      average: rate(completionSum, completionCount),
      counted: completionCount,
      albumsFinished: albumsFinished.slice(0, 6),
      albumCoverage: albumPlayCount,
      scrubbed: [...completionSongs.values()]
        .sort((a, b) => b.seeks - a.seeks || b.fwdMs + b.backMs - (a.fwdMs + a.backMs))
        .slice(0, 5)
        .map((entry) => entry),
      backMs: backMsTotal,
      coverage: completionCount,
    },
    sessions: {
      count: sessions.length,
      averageMs: sessions.length ? sessionTotal / sessions.length : 0,
      longestMs: longest,
      averageSongs: sessions.length ? songsTotal / sessions.length : 0,
      starts: [...sessionStarts.entries()]
        .map(([label, count]) => ({ label, count }))
        .sort((a, b) => b.count - a.count),
    },
    discovery: {
      newSongs: newSongs.size,
      newArtists: newArtists.size,
      repeated: [...discoveryRepeats.values()]
        .sort((a, b) => b.plays - a.plays)
        .slice(0, 5),
      comebacks: [...comebacks.values()].sort((a, b) => b.gapDays - a.gapDays).slice(0, 5),
      coverage: plays.length,
    },
    offline: {
      ms: totalMs,
      offlineMs,
      share: rate(offlineMs, totalMs),
      downloadedMs,
      streamedMs: Math.max(0, totalMs - downloadedMs),
      networks: [...networks.entries()]
        .map(([label, value]) => ({ label, ms: value.ms, plays: value.plays }))
        .sort((a, b) => b.ms - a.ms),
      networkCoverage,
      stallMs,
      stallPlays,
      stallsByNetwork: [...stallsByNetwork.entries()]
        .map(([label, ms]) => ({ label, ms }))
        .filter((entry) => entry.ms > 0)
        .sort((a, b) => b.ms - a.ms),
      formats: [...formats.values()]
        .sort((a, b) => b.ms - a.ms)
        .slice(0, 5)
        .map((entry) => ({
          label: entry.codec.toUpperCase(),
          codec: entry.codec,
          ms: entry.ms,
          plays: entry.plays,
          avgBitrate: entry.bitrateCount ? entry.bitrateSum / entry.bitrateCount : null,
          transcoded: entry.transcoded,
        })),
      formatCoverage,
    },
    outputs: {
      types: [...outputTypes.entries()]
        .map(([type, value]) => ({
          label: OUTPUT_LABEL[type] ?? type,
          ms: value.ms,
          plays: value.plays,
        }))
        .sort((a, b) => b.ms - a.ms),
      typeCoverage: outputCoverage,
      names: [...outputNames.values()].sort((a, b) => b.ms - a.ms).slice(0, 5),
      topPerType: outputsTop,
    },
    attention: {
      foregroundMs,
      backgroundMs: Math.max(0, attentionMs - foregroundMs - screenOffMs),
      screenOffMs,
      coveredMs: attentionMs,
      lyrics: top(lyricsSongs, 5),
      totalLyricsMs,
      sleep: {
        nights: sleepNights.size,
        plays: sleepPlays,
        top: top(sleepSongs, 1)[0] ?? null,
      },
      coverage: attentionCoverage,
    },
    context: {
      playlists: top(contextPlaylists, 5),
      albums: top(contextAlbums, 5),
      starts: [...contextTypes.entries()]
        .map(([label, value]) => ({ label, ms: value.ms, plays: value.plays }))
        .sort((a, b) => b.ms - a.ms),
      coverage: contextCoverage,
    },
    habits: {
      fastMs,
      speedAvg: speedCount ? speedSum / speedCount : 0,
      speedCount,
      crossfadePlays,
      crossfadeMs: crossfadeMsTotal,
      crossfadeCount,
      stars: {
        count: starCount,
        avgPlaysBefore: starCount ? playsBefore / starCount : 0,
        avgMinutesBefore: starCount ? msBefore / starCount / 60_000 : 0,
        songs: starSongs.sort((a, b) => b.ms - a.ms).slice(0, 5),
      },
    },
  };
}

interface CacheEntry {
  key: string;
  records: PlayEvent[];
  stats: Stats;
}

const cache = new Map<StatsPeriod, CacheEntry>();

/** Memoised entry point for the screen: same period + same records revision ⇒ same result. */
export function statsFor(
  records: PlayEvent[],
  period: StatsPeriod,
  rev: number,
  now = new Date(),
): Stats {
  const dayKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}`;
  const key = `${rev}|${records.length}|${dayKey}`;
  const hit = cache.get(period);
  if (hit && hit.key === key && hit.records === records) return hit.stats;
  const stats = computeStats(records, period, now);
  cache.set(period, { key, records, stats });
  return stats;
}
