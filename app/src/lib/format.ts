/** Small formatting helpers shared by every screen. */

import type { PlayEvent, ReasonEnd, ReasonStart } from './native/player';

export function pad2(n: number): string {
  return n < 10 ? `0${n}` : String(n);
}

/** 3:05, or 1:02:03 for long tracks. */
export function clock(ms: number | undefined | null): string {
  const total = Math.max(0, Math.round((ms ?? 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${pad2(m)}:${pad2(s)}` : `${m}:${pad2(s)}`;
}

/** 4 h 12 m, 42 m, 38 s. */
export function humanDuration(ms: number | undefined | null): string {
  const total = Math.max(0, Math.round((ms ?? 0) / 1000));
  if (total < 60) return `${total} s`;
  const minutes = Math.round(total / 60);
  if (minutes < 60) return `${minutes} m`;
  const h = Math.floor(minutes / 60);
  const m = minutes % 60;
  return m > 0 ? `${h} h ${m} m` : `${h} h`;
}

/** 1 h 12 m 4 s — for a play row: "2:41 of 3:05" uses clock(), this is for totals. */
export function humanDurationLong(ms: number | undefined | null): string {
  const total = Math.max(0, Math.round((ms ?? 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  if (h > 0) return `${h} h ${m} m`;
  if (m > 0) return `${m} m ${s} s`;
  return `${s} s`;
}

export function formatBytes(bytes: number | undefined | null): string {
  const b = Math.max(0, bytes ?? 0);
  if (b < 1024) return `${Math.round(b)} B`;
  const units = ['kB', 'MB', 'GB', 'TB'];
  let v = b / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v >= 10 ? Math.round(v) : v.toFixed(1)} ${units[i]}`;
}

export function formatNumber(n: number): string {
  return n.toLocaleString('en-US');
}

export function plural(n: number, one: string, many?: string): string {
  return n === 1 ? one : (many ?? `${one}s`);
}

/** "Today", "Yesterday", "Thu 3 Dec", "3 Dec 2025". */
export function dayLabel(iso: string, now = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  const startOf = (x: Date) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const diff = Math.round((startOf(now) - startOf(d)) / 86_400_000);
  if (diff === 0) return 'Today';
  if (diff === 1) return 'Yesterday';
  if (diff > 1 && diff < 7) {
    return d.toLocaleDateString('en-GB', { weekday: 'long' });
  }
  const opts: Intl.DateTimeFormatOptions =
    d.getFullYear() === now.getFullYear()
      ? { weekday: 'short', day: 'numeric', month: 'short' }
      : { day: 'numeric', month: 'short', year: 'numeric' };
  return d.toLocaleDateString('en-GB', opts);
}

/** Local wall-clock time, 21:04. */
export function timeLabel(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' });
}

export function dateTimeLabel(iso: string | null): string {
  if (!iso) return '—';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '—';
  return `${d.toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' })} · ${timeLabel(iso)}`;
}

export const START_WORDS: Record<ReasonStart, string> = {
  trackdone: 'auto',
  fwdbtn: 'next',
  backbtn: 'back',
  clickrow: 'tapped',
  appload: 'app start',
  remote: 'remote',
  unknown: 'unknown',
};

export const END_WORDS: Record<ReasonEnd, string> = {
  trackdone: 'finished',
  fwdbtn: 'skipped',
  backbtn: 'went back',
  endplay: 'queue ended',
  'pause-timeout': 'paused 30 min',
  appclose: 'app closed',
  sleeptimer: 'sleep timer',
  unknown: 'unknown',
};

export function playTransition(p: PlayEvent): string {
  const from = START_WORDS[p.reasonStart] ?? 'unknown';
  const to = p.reasonEnd ? (END_WORDS[p.reasonEnd] ?? 'unknown') : 'playing';
  return `${from} → ${to}`;
}

export function isStream(p: PlayEvent): boolean {
  return p.msPlayed >= 30_000;
}

export function isSkip(p: PlayEvent): boolean {
  return p.reasonEnd === 'fwdbtn' && p.msPlayed < 30_000;
}

/** 0..1 fraction of the track actually listened. */
export function listenedFraction(p: PlayEvent): number {
  const duration = p.track.durationMs || 0;
  if (duration <= 0) return p.msPlayed > 0 ? 1 : 0;
  return Math.max(0, Math.min(1, p.msPlayed / duration));
}

export function weekStart(now = new Date()): Date {
  const d = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const dow = (d.getDay() + 6) % 7; // Monday = 0
  d.setDate(d.getDate() - dow);
  return d;
}

export function monthStart(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), 1);
}

export function dayStart(now = new Date()): Date {
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
}

export function titleCase(s: string): string {
  return s.length ? s[0].toUpperCase() + s.slice(1) : s;
}
