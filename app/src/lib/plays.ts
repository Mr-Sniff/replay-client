/** Listen statistics and the short observational lines, computed from local play records. */

import type { PlayEvent } from './native/player';
import { ReplayPlayer } from './native/player';
import { knownArtistNames, normName, playArtists } from './stats/compute';
import {
  dayLabel,
  humanDuration,
  isSkip,
  monthStart,
  plural,
  weekStart,
} from './format';

/** Fetch a chunk of history, newest first, walking backwards with beforeStart. */
export async function loadPlays(max = 2000, pageSize = 500): Promise<PlayEvent[]> {
  const all: PlayEvent[] = [];
  const seen = new Set<string>();
  let before: string | undefined;
  try {
    while (all.length < max) {
      const res = await ReplayPlayer.getPlays({
        limit: pageSize,
        ...(before ? { beforeStart: before } : {}),
      });
      const plays = res.plays ?? [];
      if (!plays.length) break;
      let added = 0;
      for (const play of plays) {
        if (seen.has(play.id)) continue;
        seen.add(play.id);
        all.push(play);
        added++;
      }
      if (plays.length < pageSize || added === 0) break;
      const last = plays[plays.length - 1];
      if (!last.start || last.start === before) break;
      before = last.start;
    }
  } catch {
    // return what we have
  }
  all.sort((a, b) => (a.start < b.start ? 1 : a.start > b.start ? -1 : 0));
  return all;
}

export function sumMs(plays: PlayEvent[]): number {
  return plays.reduce((total, p) => total + Math.max(0, p.msPlayed || 0), 0);
}

export function playsSince(plays: PlayEvent[], since: Date): PlayEvent[] {
  const iso = since.toISOString();
  return plays.filter((p) => p.start >= iso);
}

/** Same local calendar day. */
export function isToday(value: string, now = new Date()): boolean {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return false;
  return (
    d.getFullYear() === now.getFullYear() &&
    d.getMonth() === now.getMonth() &&
    d.getDate() === now.getDate()
  );
}

export interface Totals {
  ms: number;
  plays: number;
  streams: number;
}

export function totalsOf(plays: PlayEvent[]): Totals {
  let ms = 0;
  let streams = 0;
  for (const p of plays) {
    ms += Math.max(0, p.msPlayed || 0);
    if (p.msPlayed >= 30_000) streams++;
  }
  return { ms, plays: plays.length, streams };
}

export interface TopEntry {
  id: string;
  title: string;
  sub: string;
  ms: number;
  plays: number;
}

function topBy(
  plays: PlayEvent[],
  keyOf: (p: PlayEvent) => string,
  titleOf: (p: PlayEvent) => string,
  subOf: (p: PlayEvent) => string,
  limit: number,
): TopEntry[] {
  const map = new Map<string, TopEntry>();
  for (const p of plays) {
    const key = keyOf(p);
    if (!key) continue;
    let entry = map.get(key);
    if (!entry) {
      entry = { id: key, title: titleOf(p), sub: subOf(p), ms: 0, plays: 0 };
      map.set(key, entry);
    }
    entry.ms += Math.max(0, p.msPlayed || 0);
    entry.plays += 1;
  }
  return [...map.values()].sort((a, b) => b.ms - a.ms).slice(0, limit);
}

export function topTracks(plays: PlayEvent[], limit = 5): TopEntry[] {
  return topBy(
    plays,
    (p) => p.track.navidromeId || p.track.title,
    (p) => p.track.title,
    (p) => p.track.artist,
    limit,
  );
}

/** Top artists; a collab play counts in full for every credited artist. */
export function topArtists(plays: PlayEvent[], limit = 9): TopEntry[] {
  const known = knownArtistNames(plays);
  const map = new Map<string, TopEntry & { titles: Set<string> }>();
  for (const p of plays) {
    for (const artist of playArtists(p, known)) {
      const key = normName(artist.name);
      let entry = map.get(key);
      if (!entry) {
        entry = { id: key, title: artist.name, sub: '', ms: 0, plays: 0, titles: new Set() };
        map.set(key, entry);
      }
      entry.ms += Math.max(0, p.msPlayed || 0);
      entry.plays += 1;
      entry.titles.add(p.track.title);
    }
  }
  return [...map.values()]
    .sort((a, b) => b.ms - a.ms)
    .slice(0, limit)
    .map(({ titles, ...entry }) => ({
      ...entry,
      sub: `${titles.size} ${plural(titles.size, 'song')}`,
    }));
}

export function topAlbums(plays: PlayEvent[], limit = 5): TopEntry[] {
  return topBy(
    plays,
    (p) => `${p.track.album}::${p.track.artist}`,
    (p) => p.track.album || 'Unknown album',
    (p) => p.track.artist,
    limit,
  );
}

export function hourHistogram(plays: PlayEvent[]): number[] {
  const hours = Array.from({ length: 24 }, () => 0);
  for (const p of plays) {
    const h = new Date(p.start).getHours();
    if (h >= 0 && h < 24) hours[h]++;
  }
  return hours;
}

export function skipStats(plays: PlayEvent[]): { skips: number; finished: number; rate: number } {
  let skips = 0;
  let finished = 0;
  for (const p of plays) {
    if (p.end === null) continue;
    finished++;
    if (isSkip(p)) skips++;
  }
  return { skips, finished, rate: finished ? skips / finished : 0 };
}

/** Same day number in any earlier month of this year, or this date in earlier years. */
export function onThisDay(plays: PlayEvent[], now = new Date()): PlayEvent[] {
  const year = now.getFullYear();
  const month = now.getMonth();
  const date = now.getDate();
  return plays
    .filter((p) => {
      const d = new Date(p.start);
      if (d.getDate() !== date) return false;
      if (d.getFullYear() < year) return true;
      return d.getFullYear() === year && d.getMonth() < month;
    })
    .sort((a, b) => (a.start < b.start ? 1 : -1));
}

export function uniqueArtists(plays: PlayEvent[]): number {
  const known = knownArtistNames(plays);
  const names = new Set<string>();
  for (const p of plays) for (const artist of playArtists(p, known)) names.add(normName(artist.name));
  return names.size;
}

export function busiestHour(plays: PlayEvent[]): number | null {
  const hours = hourHistogram(plays);
  let best = -1;
  let at: number | null = null;
  hours.forEach((v, h) => {
    if (v > best) {
      best = v;
      at = h;
    }
  });
  return at;
}

/** Home hero line: "4 h 12 m this week. Mostly Helen Sun." */
export function homeLine(plays: PlayEvent[], now = new Date()): string {
  const week = playsSince(plays, weekStart(now));
  if (!week.length) {
    return 'Nothing played this week. Silence is also a kind of record.';
  }
  const ms = sumMs(week);
  const top = topArtists(week, 1)[0];
  const head = `${humanDuration(ms)} this week`;
  if (!top) return `${head}.`;
  return `${head}. Mostly ${top.title}.`;
}

/** A handful of wry observations for the Replay tab. */
export function replayLines(plays: PlayEvent[], now = new Date()): string[] {
  const lines: string[] = [];
  const month = playsSince(plays, monthStart(now));
  const skip = skipStats(month);
  if (month.length) {
    const top = topArtists(month, 1)[0];
    if (top) lines.push(`${month.length} ${plural(month.length, 'play')} this month; ${top.title} led the way.`);
    const hour = busiestHour(month);
    if (hour !== null) {
      const part = hour < 6 ? 'night' : hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
      lines.push(
        `You listen most around ${String(hour).padStart(2, '0')}:00. The ${part} knows.`,
      );
    }
    if (skip.finished > 0) {
      lines.push(
        `${skip.skips} of ${skip.finished} ended early — a ${Math.round(skip.rate * 100)}% skip rate.`,
      );
    }
    const artists = uniqueArtists(month);
    lines.push(`${artists} ${plural(artists, 'artist')} in rotation.`);
  } else {
    lines.push('No listening this month yet. The first play is waiting.');
  }
  const today = onThisDay(plays, now);
  if (today.length) {
    lines.push(
      `${today.length} ${plural(today.length, 'play')} from this day in earlier months or years. You were here before.`,
    );
  } else {
    lines.push('Nothing from this day before. A new page.');
  }
  return lines;
}

export interface DayGroup {
  key: string;
  label: string;
  plays: PlayEvent[];
  ms: number;
  streams: number;
}

export function groupByDay(plays: PlayEvent[]): DayGroup[] {
  const map = new Map<string, DayGroup>();
  for (const p of plays) {
    const d = new Date(p.start);
    if (Number.isNaN(d.getTime())) continue;
    const key = `${d.getFullYear()}-${d.getMonth() + 1}-${d.getDate()}`;
    let group = map.get(key);
    if (!group) {
      group = { key, label: dayLabel(p.start), plays: [], ms: 0, streams: 0 };
      map.set(key, group);
    }
    group.plays.push(p);
    group.ms += Math.max(0, p.msPlayed || 0);
    if (p.msPlayed >= 30_000) group.streams++;
  }
  return [...map.values()];
}
