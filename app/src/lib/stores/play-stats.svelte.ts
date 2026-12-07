/**
 * Aggregated listening totals for the Library's "most played" / "recently played" sorts.
 *
 * The plays store only keeps the newest page (and changes with every position tick), so scanning it
 * per row was both slow and missing older history. This store folds every closed play into four
 * key sets (track id, title/artist, album/artist, artist) once and persists the totals, then catches
 * up incrementally from the newest counted play on the next start.
 */

import type { PlayEvent } from '../native/player';
import { ReplayPlayer } from '../native/player';
import { cacheKey, cacheReady, peekCache, writeCache } from '../api/cache';
import { player } from './player.svelte';

export interface PlayStats {
  ms: number;
  plays: number;
  last: number;
}

interface Stored {
  v: 1;
  /** ISO start of the newest closed play counted; null when nothing was counted yet. */
  newestStart: string | null;
  /** Ids of plays whose start equals newestStart, so the inclusive sinceStart fetch does not double count. */
  seen: string[];
  byTrack: Record<string, PlayStats>;
  byTitleArtist: Record<string, PlayStats>;
  byAlbumArtist: Record<string, PlayStats>;
  byArtist: Record<string, PlayStats>;
}

const PAGE = 500;
const MAX_PAGES = 200;
const SAVE_DELAY_MS = 1000;
const KEY = cacheKey('local', 'device', 'playStats');
const ZERO: PlayStats = { ms: 0, plays: 0, last: 0 };

function keyAlbumArtist(album: string, artist: string): string {
  return `${album}\u0000${artist}`;
}

function keyTitleArtist(title: string, artist: string): string {
  return `${title}\u0000${artist}`;
}

function toStatsMap(value: unknown): Map<string, PlayStats> {
  const map = new Map<string, PlayStats>();
  if (!value || typeof value !== 'object') return map;
  for (const [key, stats] of Object.entries(value as Record<string, unknown>)) {
    if (!stats || typeof stats !== 'object') continue;
    const { ms, plays, last } = stats as Partial<PlayStats>;
    if (typeof ms !== 'number' || typeof plays !== 'number' || typeof last !== 'number') continue;
    map.set(key, { ms, plays, last });
  }
  return map;
}

class PlayStatsStore {
  /** Bumped when a total changes; rows read it so they recompute only when history moves. */
  rev = $state(0);

  private byTrack = new Map<string, PlayStats>();
  private byTitleArtist = new Map<string, PlayStats>();
  private byAlbumArtist = new Map<string, PlayStats>();
  private byArtist = new Map<string, PlayStats>();
  private newestStart: string | null = null;
  private seen = new Set<string>();
  private started = false;
  private initPromise: Promise<void> | null = null;
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private rebuildTimer: ReturnType<typeof setTimeout> | null = null;
  private rebuilding = false;
  private rebuildAgain = false;

  init(): Promise<void> {
    if (this.initPromise) return this.initPromise;
    this.initPromise = this.start();
    return this.initPromise;
  }

  private async start(): Promise<void> {
    await cacheReady;
    const stored = peekCache<Stored>(KEY);
    if (stored && stored.v === 1 && stored.newestStart) {
      this.restore(stored);
      // Paint the persisted totals right away; the catch-up below is only for newer plays.
      this.rev += 1;
      try {
        await this.catchUp();
      } catch {
        // Bridge unavailable: keep the persisted totals and retry the catch-up next start.
        this.restore(stored);
      }
    } else {
      await this.rebuildNow();
    }
    this.started = true;
    this.rev += 1;
    this.saveNow();
  }

  /** A closed play arrived from the player; add it if it is beyond the counted frontier. */
  observe(play: PlayEvent): void {
    if (!this.started || play.end === null) return;
    if (this.newestStart && play.start < this.newestStart) return;
    if (play.start === this.newestStart) {
      if (this.seen.has(play.id)) return;
      this.seen.add(play.id);
    } else {
      this.newestStart = play.start;
      this.seen = new Set([play.id]);
    }
    this.count(play);
    this.rev += 1;
    this.scheduleSave();
  }

  /** deletePlay/clearPlays changed history; the exact old totals are not worth patching. */
  rebuildLater(): void {
    if (!this.started || this.rebuildTimer !== null) return;
    this.rebuildTimer = setTimeout(() => {
      this.rebuildTimer = null;
      void this.rebuildNow();
    }, SAVE_DELAY_MS);
  }

  /* ---------- lookups (aggregate plus the cheap in-progress overlay) ---------- */

  track(id: string): PlayStats {
    return this.lookup(this.byTrack, id, (play) => play.track.navidromeId === id);
  }

  albumArtist(album: string, artist: string): PlayStats {
    const key = keyAlbumArtist(album, artist);
    return this.lookup(
      this.byAlbumArtist,
      key,
      (play) => play.track.album === album && play.track.artist === artist,
    );
  }

  artist(name: string): PlayStats {
    return this.lookup(this.byArtist, name, (play) => play.track.artist === name);
  }

  /**
   * A track row matches a play by id OR by title/artist. The aggregate cannot tell whether the two
   * keys overlap without keeping every play id, so prefer the id totals and only fall back to the
   * title/artist entry when the id has no history at all (the old OR predicate's common case).
   */
  song(id: string, title: string, artist: string): PlayStats {
    const byId = this.lookup(this.byTrack, id, (play) => play.track.navidromeId === id);
    if (byId.plays > 0) return byId;
    return this.lookup(
      this.byTitleArtist,
      keyTitleArtist(title, artist),
      (play) => play.track.title === title && play.track.artist === artist,
    );
  }

  /** Sum of the playlist's songs; ids were unique already, so this mirrors the per-play scan. */
  playlist(ids: ReadonlySet<string>): PlayStats {
    void this.rev;
    let ms = 0;
    let plays = 0;
    let last = 0;
    for (const id of ids) {
      const stats = this.byTrack.get(id);
      if (!stats) continue;
      ms += stats.ms;
      plays += stats.plays;
      if (stats.last > last) last = stats.last;
    }
    return this.withCurrent({ ms, plays, last }, (play) => ids.has(play.track.navidromeId));
  }

  private lookup(
    map: Map<string, PlayStats>,
    key: string,
    match: (play: PlayEvent) => boolean,
  ): PlayStats {
    void this.rev;
    return this.withCurrent(map.get(key) ?? ZERO, match);
  }

  /** The open play is not in the aggregate yet; add it without rescanning history. */
  private withCurrent(base: PlayStats, match: (play: PlayEvent) => boolean): PlayStats {
    const current = player.currentPlay;
    if (!current || current.end !== null || !match(current)) return base;
    const at = Date.parse(current.start);
    return {
      ms: base.ms + current.msPlayed,
      plays: base.plays + 1,
      last: Math.max(base.last, Number.isFinite(at) ? at : 0),
    };
  }

  /* ---------- aggregation ---------- */

  private count(play: PlayEvent): void {
    const at = Date.parse(play.start);
    if (!Number.isFinite(at)) return;
    this.add(this.byTrack, play.track.navidromeId, play, at);
    this.add(this.byTitleArtist, keyTitleArtist(play.track.title, play.track.artist), play, at);
    this.add(this.byAlbumArtist, keyAlbumArtist(play.track.album, play.track.artist), play, at);
    this.add(this.byArtist, play.track.artist, play, at);
  }

  private add(
    map: Map<string, PlayStats>,
    key: string,
    play: PlayEvent,
    at: number,
  ): void {
    if (!key) return;
    const stats = map.get(key);
    if (stats) {
      stats.ms += play.msPlayed;
      stats.plays += 1;
      if (at > stats.last) stats.last = at;
    } else {
      map.set(key, { ms: play.msPlayed, plays: 1, last: at });
    }
  }

  /**
   * Fetch every play since the counted frontier (inclusive) and fold in the closed ones. Plays at
   * the exact frontier are skipped through `seen`; anything newer moves it.
   */
  private async catchUp(): Promise<void> {
    const cursor = this.newestStart;
    if (!cursor) {
      await this.rebuildNow();
      return;
    }
    let before: string | undefined;
    let frontier = cursor;
    let frontierSeen = new Set(this.seen);
    let exhausted = false;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await ReplayPlayer.getPlays({
        limit: PAGE,
        sinceStart: cursor,
        ...(before ? { beforeStart: before } : {}),
      });
      const plays = res.plays ?? [];
      if (!plays.length) {
        exhausted = true;
        break;
      }
      for (const play of plays) {
        if (play.end === null || play.start < cursor) continue;
        // Boundary plays were already counted before; newer ones are the real catch-up.
        if (play.start === cursor && this.seen.has(play.id)) continue;
        this.count(play);
        if (play.start > frontier) {
          frontier = play.start;
          frontierSeen = new Set([play.id]);
        } else if (play.start === frontier) {
          frontierSeen.add(play.id);
        }
      }
      if (plays.length < PAGE) {
        exhausted = true;
        break;
      }
      const oldest = plays[plays.length - 1];
      if (!oldest.start || oldest.start === before) {
        exhausted = true;
        break;
      }
      before = oldest.start;
    }
    if (!exhausted) {
      // More history than one catch-up can page through: the frontier would be wrong, so rebuild.
      if (!(await this.rebuildNow())) throw new Error('play stats rebuild failed');
      return;
    }
    this.newestStart = frontier;
    this.seen = frontierSeen;
  }

  /** Page backwards through the whole log (like plays.all) and recompute every total. */
  private async rebuildNow(): Promise<boolean> {
    if (this.rebuilding) {
      this.rebuildAgain = true;
      return false;
    }
    this.rebuilding = true;
    try {
      let plays: PlayEvent[];
      try {
        plays = await this.fetchAll();
      } catch {
        // No history available: leave the current totals alone.
        return false;
      }
      this.byTrack.clear();
      this.byTitleArtist.clear();
      this.byAlbumArtist.clear();
      this.byArtist.clear();
      this.newestStart = null;
      this.seen.clear();
      // Newest first, but count() and the frontier logic do not depend on the order.
      for (const play of plays) {
        if (play.end === null) continue;
        if (play.start > (this.newestStart ?? '')) {
          this.newestStart = play.start;
          this.seen = new Set([play.id]);
        } else if (play.start === this.newestStart) {
          this.seen.add(play.id);
        }
        this.count(play);
      }
      this.saveNow();
      this.rev += 1;
      return true;
    } finally {
      this.rebuilding = false;
      if (this.rebuildAgain) {
        this.rebuildAgain = false;
        void this.rebuildNow();
      }
    }
  }

  private async fetchAll(): Promise<PlayEvent[]> {
    const out: PlayEvent[] = [];
    const seen = new Set<string>();
    let before: string | undefined;
    for (let page = 0; page < MAX_PAGES; page++) {
      const res = await ReplayPlayer.getPlays({
        limit: PAGE,
        ...(before ? { beforeStart: before } : {}),
      });
      const plays = res.plays ?? [];
      if (!plays.length) break;
      let added = 0;
      for (const play of plays) {
        if (seen.has(play.id)) continue;
        seen.add(play.id);
        out.push(play);
        added++;
      }
      if (plays.length < PAGE || added === 0) break;
      const last = plays[plays.length - 1];
      if (!last.start || last.start === before) break;
      before = last.start;
    }
    return out;
  }

  /* ---------- persistence ---------- */

  private restore(stored: Stored): void {
    this.byTrack = toStatsMap(stored.byTrack);
    this.byTitleArtist = toStatsMap(stored.byTitleArtist);
    this.byAlbumArtist = toStatsMap(stored.byAlbumArtist);
    this.byArtist = toStatsMap(stored.byArtist);
    this.newestStart = typeof stored.newestStart === 'string' ? stored.newestStart : null;
    this.seen = new Set(Array.isArray(stored.seen) ? stored.seen.filter((id) => typeof id === 'string') : []);
  }

  private snapshot(): Stored {
    return {
      v: 1,
      newestStart: this.newestStart,
      seen: [...this.seen],
      byTrack: Object.fromEntries(this.byTrack),
      byTitleArtist: Object.fromEntries(this.byTitleArtist),
      byAlbumArtist: Object.fromEntries(this.byAlbumArtist),
      byArtist: Object.fromEntries(this.byArtist),
    };
  }

  private scheduleSave(): void {
    if (this.saveTimer !== null) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      this.saveNow();
    }, SAVE_DELAY_MS);
  }

  private saveNow(): void {
    writeCache(KEY, this.snapshot());
  }
}

export const playStats = new PlayStatsStore();
