'use strict';

/**
 * Chromecast / Google TV control over CASTV2 with the default media receiver.
 *
 * The receiver plays one relay URL at a time. A 1 s status poll (plus the receiver's own
 * MEDIA_STATUS broadcasts) drives position/playing and auto-advances the queue at track end.
 */

const { Client, DefaultMediaReceiver } = require('castv2-client');

function mediaFor(item, relay) {
  const cover = relay.coverUrl(item.id);
  const metadata = {
    // 3 = MusicTrackMediaMetadata; the default receiver also accepts the generic shape.
    type: 0,
    metadataType: 3,
    title: item.title,
    songName: item.title,
    artist: item.artist,
    albumName: item.album,
    images: cover ? [{ url: cover }] : [],
  };
  return {
    contentId: relay.trackUrl(item.id),
    contentType: relay.mimeFor(item.id),
    streamType: 'BUFFERED',
    metadata,
  };
}

class ChromecastSession {
  /**
   * @param {{ device: any, relay: any, items: any[], index: number, positionMs: number,
   *           repeat: 'off'|'all'|'one', onStatus: (status: any) => void, log?: Function }} options
   */
  constructor(options) {
    this.device = options.device;
    this.relay = options.relay;
    this.items = options.items;
    this.index = Math.max(0, Math.min(options.items.length - 1, options.index || 0));
    this.positionMs = Math.max(0, options.positionMs || 0);
    this.durationMs = this.items[this.index]?.durationMs || 0;
    this.repeat = options.repeat || 'off';
    this.onStatus = options.onStatus;
    this.log = options.log || (() => {});
    this.playing = false;
    this.ended = false;
    this.hasPlayed = false;
    this.stopping = false;
    this.advancing = false;
    this.timer = null;
    this.volume = 100;
    this.client = null;
    this.player = null;
  }

  get item() {
    return this.items[this.index] || null;
  }

  emit(patch = {}) {
    if (this.stopping) return;
    this.onStatus({
      playing: this.playing,
      positionMs: Math.max(0, Math.round(this.positionMs)),
      durationMs: Math.max(0, Math.round(this.durationMs || this.item?.durationMs || 0)),
      index: this.index,
      volume: this.volume,
      ended: this.ended,
      ...patch,
    });
  }

  async start() {
    this.stopping = false;
    const host = this.device.host;
    if (!host) throw new Error('Chromecast address is missing');
    const port = this.device.port || 8009;
    const client = new Client();
    this.client = client;

    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error(`Could not connect to ${this.device.name}`));
      }, 8000);
      client.once('error', (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(error);
      });
      this.log(`chromecast ${this.device.name} at ${host}:${port}`);
      client.connect({ host, port }, () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
    });

    client.on('error', (error) => {
      this.log('chromecast error:', error && error.message ? error.message : error);
    });

    this.player = await new Promise((resolve, reject) => {
      client.launch(DefaultMediaReceiver, (error, player) => {
        if (error) reject(error);
        else resolve(player);
      });
    });

    this.player.on('status', (status) => this.applyStatus(status));
    await this.load(this.index, this.positionMs, true);
    this.schedulePoll();
  }

  async load(index, positionMs, autoplay) {
    const item = this.items[index];
    if (!item) throw new Error('cast queue is empty');
    this.index = index;
    this.positionMs = Math.max(0, positionMs || 0);
    this.durationMs = item.durationMs || 0;
    this.ended = false;
    this.hasPlayed = false;
    this.playing = false;

    const media = mediaFor(item, this.relay);
    const options = {
      autoplay,
      // castv2-client's MediaController reads currentTime; startTime is kept for other senders.
      currentTime: Math.max(0, this.positionMs / 1000),
      startTime: Math.max(0, this.positionMs / 1000),
      repeatMode: 'REPEAT_OFF',
    };
    await new Promise((resolve, reject) => {
      this.player.load(media, options, (error, status) => {
        if (error) reject(error);
        else resolve(status);
      });
    });
    this.emit();
  }

  applyStatus(status) {
    if (!status || this.stopping) return;
    const state = String(status.playerState || '').toUpperCase();
    if (state === 'PLAYING' || state === 'BUFFERING') {
      this.playing = true;
      if (state === 'PLAYING') this.hasPlayed = true;
    } else if (state === 'PAUSED') {
      this.playing = false;
    }

    if (Number.isFinite(status.currentTime)) this.positionMs = Math.max(0, status.currentTime * 1000);
    const mediaDuration = status.media && Number(status.media.duration);
    if (Number.isFinite(mediaDuration) && mediaDuration > 0) {
      this.durationMs = Math.round(mediaDuration * 1000);
    } else if (this.item?.durationMs) {
      this.durationMs = this.item.durationMs;
    }
    const level = status.volume && Number(status.volume.level);
    if (Number.isFinite(level)) this.volume = Math.round(level * 100);

    if (
      !this.advancing &&
      this.hasPlayed &&
      state === 'IDLE' &&
      (status.idleReason === 'FINISHED' ||
        status.idleReason === 'ERROR' ||
        status.idleReason === undefined)
    ) {
      this.advancing = true;
      void this.advance()
        .catch((error) => {
          this.log('chromecast advance failed:', error && error.message ? error.message : error);
          this.playing = false;
        })
        .finally(() => {
          this.advancing = false;
        });
    }

    this.emit();
  }

  schedulePoll() {
    if (this.stopping || this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.poll();
    }, 1000);
    if (this.timer.unref) this.timer.unref();
  }

  async poll() {
    if (this.stopping || !this.player) return;
    try {
      const status = await new Promise((resolve, reject) => {
        this.player.getStatus((error, value) => (error ? reject(error) : resolve(value)));
      });
      this.applyStatus(status);
    } catch (error) {
      this.log('chromecast status failed:', error && error.message ? error.message : error);
    }
    if (!this.stopping) this.schedulePoll();
  }

  async play() {
    if (this.ended) {
      await this.load(this.index, 0, true);
      return;
    }
    await new Promise((resolve, reject) => {
      this.player.play((error, status) => (error ? reject(error) : resolve(status)));
    });
    this.playing = true;
    this.emit();
    this.schedulePoll();
  }

  async pause() {
    await new Promise((resolve, reject) => {
      this.player.pause((error, status) => (error ? reject(error) : resolve(status)));
    });
    this.playing = false;
    this.emit();
  }

  async seek(positionMs) {
    const target = Math.max(0, Math.min(this.durationMs || positionMs, positionMs));
    await new Promise((resolve, reject) => {
      this.player.seek(target / 1000, (error, status) => (error ? reject(error) : resolve(status)));
    });
    this.positionMs = target;
    this.emit();
  }

  async loadIndex(index, autoplay) {
    const target = Math.max(0, Math.min(this.items.length - 1, index));
    await this.load(target, 0, autoplay);
  }

  async next() {
    if (this.index + 1 < this.items.length) await this.loadIndex(this.index + 1, this.playing);
    else if (this.repeat === 'all' && this.items.length) await this.loadIndex(0, this.playing);
    else {
      this.ended = true;
      this.playing = false;
      this.hasPlayed = false;
      await this.stopMedia();
      this.emit();
    }
  }

  async previous() {
    await this.loadIndex(Math.max(0, this.index - 1), this.playing);
  }

  async skipTo(index) {
    await this.loadIndex(index, this.playing);
  }

  setRepeat(mode) {
    if (mode === 'off' || mode === 'all' || mode === 'one') this.repeat = mode;
  }

  async setVolume(volume) {
    this.volume = Math.max(0, Math.min(100, Math.round(volume)));
    if (!this.client) return;
    await new Promise((resolve, reject) => {
      this.client.setVolume({ level: this.volume / 100 }, (error) => (error ? reject(error) : resolve()));
    });
    this.emit();
  }

  async advance() {
    this.hasPlayed = false;
    if (this.repeat === 'one') {
      await this.load(this.index, 0, true);
      return;
    }
    if (this.index + 1 < this.items.length) {
      await this.load(this.index + 1, 0, true);
      return;
    }
    if (this.repeat === 'all' && this.items.length) {
      await this.load(0, 0, true);
      return;
    }
    this.ended = true;
    this.playing = false;
    this.positionMs = this.durationMs;
    this.emit();
  }

  stopMedia() {
    if (!this.player) return Promise.resolve();
    return new Promise((resolve) => {
      const timer = setTimeout(resolve, 1500);
      if (timer.unref) timer.unref();
      this.player.stop(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  async stop() {
    this.stopping = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    try {
      await this.stopMedia();
    } catch {
      // receiver may already be idle
    }
    if (this.client && this.player) {
      try {
        this.client.stop(this.player, () => {});
      } catch {
        // best effort
      }
    }
    this.close();
    this.playing = false;
  }

  close() {
    if (this.client) {
      try {
        this.client.close();
      } catch {
        // already closed
      }
      this.client = null;
    }
    this.player = null;
  }

  async destroy() {
    await this.stop();
  }
}

module.exports = { ChromecastSession };
