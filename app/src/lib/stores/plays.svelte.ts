/** The local listening log, shared by Home and Activity. */

import { ReplayPlayer } from '../native/player';
import type { PlayEvent } from '../native/player';
import { playStats } from './play-stats.svelte';

const PAGE = 150;

class PlaysStore {
  plays = $state<PlayEvent[]>([]);
  loading = $state(false);
  done = $state(false);
  error = $state('');
  /** Bumped whenever the set of closed plays changes. */
  rev = $state(0);

  private started = false;

  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;
    ReplayPlayer.addListener('play', (play) => {
      if (play.end !== null) this.ingest(play);
    }).catch(() => undefined);
    await this.loadMore();
  }

  async loadMore(): Promise<void> {
    if (this.loading || this.done) return;
    this.loading = true;
    this.error = '';
    try {
      const before = this.plays.length ? this.plays[this.plays.length - 1].start : undefined;
      const res = await ReplayPlayer.getPlays({
        limit: PAGE,
        ...(before ? { beforeStart: before } : {}),
      });
      const next = res.plays ?? [];
      const known = new Set(this.plays.map((p) => p.id));
      const fresh = next.filter((p) => !known.has(p.id));
      this.plays = [...this.plays, ...fresh].sort((a, b) =>
        a.start < b.start ? 1 : a.start > b.start ? -1 : 0,
      );
      if (next.length < PAGE || fresh.length === 0) this.done = true;
    } catch (err) {
      this.error = err instanceof Error ? err.message : 'Could not read the listening log.';
      this.done = true;
    } finally {
      this.loading = false;
    }
  }

  /** A play was opened, updated or closed. Closed plays join the history immediately. */
  ingest(play: PlayEvent): void {
    if (play.end === null) return;
    const at = this.plays.findIndex((p) => p.id === play.id);
    if (at >= 0) {
      const next = [...this.plays];
      next[at] = play;
      this.plays = next;
    } else {
      this.plays = [play, ...this.plays].sort((a, b) =>
        a.start < b.start ? 1 : a.start > b.start ? -1 : 0,
      );
    }
    this.rev += 1;
    // Fold the closed play into the Library totals if they are already loaded.
    playStats.observe(play);
  }

  remove(id: string): void {
    this.plays = this.plays.filter((p) => p.id !== id);
    this.rev += 1;
    playStats.rebuildLater();
  }

  clear(): void {
    this.plays = [];
    this.done = false;
    this.rev += 1;
    playStats.rebuildLater();
  }

  /** Newest first, including the in-progress play on top. */
  merged(current: PlayEvent | null): PlayEvent[] {
    if (!current) return this.plays;
    if (current.end !== null && this.plays.some((p) => p.id === current.id)) return this.plays;
    return [current, ...this.plays.filter((p) => p.id !== current.id)];
  }

  async all(): Promise<PlayEvent[]> {
    const out: PlayEvent[] = [];
    const seen = new Set<string>();
    let before: string | undefined;
    for (let page = 0; page < 200; page++) {
      const res = await ReplayPlayer.getPlays({
        limit: 500,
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
      if (plays.length < 500 || added === 0) break;
      const last = plays[plays.length - 1];
      if (!last.start || last.start === before) break;
      before = last.start;
    }
    return out.sort((a, b) => (a.start < b.start ? 1 : a.start > b.start ? -1 : 0));
  }
}

export const plays = new PlaysStore();
