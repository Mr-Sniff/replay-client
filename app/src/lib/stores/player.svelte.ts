/** Live player state from the native bridge (or the web fallback). */

import { ReplayPlayer } from '../native/player';
import type {
  NetworkState,
  PlayEvent,
  PlayerState,
  QueueState,
} from '../native/player';
import { downloads } from './downloads.svelte';

const EMPTY_STATE: PlayerState = {
  playing: false,
  buffering: false,
  index: -1,
  current: null,
  positionMs: 0,
  durationMs: 0,
  shuffle: false,
  repeat: 'off',
  fromDownload: false,
};

class PlayerStore {
  state = $state<PlayerState>({ ...EMPTY_STATE });
  queue = $state<QueueState>({ items: [], index: -1 });
  network = $state<NetworkState>({
    online: typeof navigator === 'undefined' ? true : navigator.onLine,
    wifi: true,
  });
  /** The newest play record, or the in-progress one (end === null). */
  currentPlay = $state<PlayEvent | null>(null);
  /** Bumped when a play is closed, so the listening log can refresh. */
  playsVersion = $state(0);
  ready = $state(false);

  private started = false;

  async init(): Promise<void> {
    if (this.started) return;
    this.started = true;

    ReplayPlayer.addListener('state', (s) => {
      this.state = s;
    }).catch(() => undefined);

    ReplayPlayer.addListener('queue', (q) => {
      this.queue = q;
    }).catch(() => undefined);

    ReplayPlayer.addListener('play', (p) => {
      this.currentPlay = p;
      this.playsVersion += 1;
    }).catch(() => undefined);

    ReplayPlayer.addListener('network', (n) => {
      this.network = n;
    }).catch(() => undefined);

    ReplayPlayer.addListener('downloads', ({ track }) => {
      downloads.applyEvent(track);
    }).catch(() => undefined);

    const syncOnline = () => {
      this.network = {
        online: navigator.onLine,
        wifi: this.network.wifi,
      };
    };
    window.addEventListener('online', syncOnline);
    window.addEventListener('offline', syncOnline);

    try {
      const [state, queue, network] = await Promise.all([
        ReplayPlayer.getState(),
        ReplayPlayer.getQueue(),
        ReplayPlayer.getNetwork(),
      ]);
      this.state = state;
      this.queue = queue;
      this.network = network;
    } catch {
      // Native side may not be ready yet; listeners will fill in.
    }
    this.ready = true;
  }

  get progress(): number {
    const d = this.state.durationMs;
    if (!d) return 0;
    return Math.max(0, Math.min(1, this.state.positionMs / d));
  }

  get hasTrack(): boolean {
    return this.state.current !== null;
  }

  get inProgress(): PlayEvent | null {
    return this.currentPlay && this.currentPlay.end === null ? this.currentPlay : null;
  }

  isCurrent(id: string): boolean {
    return this.state.current?.id === id;
  }

  isPlayingId(id: string): boolean {
    return this.state.current?.id === id && this.state.playing;
  }

  async toggle(): Promise<void> {
    await ReplayPlayer.toggle();
  }
}

export const player = new PlayerStore();
