'use strict';

/**
 * Orchestrates discovery, the LAN relay and the active renderer session. Main.js validates the
 * IPC inputs; this module owns casting state and pushes 'cast-devices'/'cast-status' events to the
 * renderer.
 */

const { CastRelay, castTarget, dlnaTarget } = require('./relay');
const { CastDiscovery } = require('./discovery');
const { ChromecastSession } = require('./chromecast');
const { DlnaSession } = require('./dlna');
const { detectFirewall, normalizeCidr } = require('./firewall');

class CastService {
  /**
   * @param {{ send: (channel: string, payload: any) => void, libraryDir: () => string,
   *           getDownload: (id: string) => any, isFirewallPortAllowed?: (port: number) => boolean,
   *           log?: Function }} options
   */
  constructor(options) {
    this.send = options.send;
    this.libraryDir = options.libraryDir;
    this.getDownload = options.getDownload;
    this.isFirewallPortAllowed = options.isFirewallPortAllowed || (() => false);
    this.log = options.log || ((...args) => console.log('[cast]', ...args));
    this.discovery = null;
    this.active = null;
    this.lastStatus = null;
  }

  ensureDiscovery() {
    if (!this.discovery) {
      this.discovery = new CastDiscovery({
        onDevices: (devices, scanning) => {
          this.send('cast-devices', {
            devices: devices.map((device) => ({
              id: device.id,
              name: device.name,
              type: device.type,
              ...(device.model ? { model: device.model } : {}),
            })),
            scanning,
          });
        },
        log: this.log,
      });
    }
    return this.discovery;
  }

  discoverStart() {
    const discovery = this.ensureDiscovery();
    const devices = discovery.start();
    return {
      devices: devices.map((device) => ({
        id: device.id,
        name: device.name,
        type: device.type,
        ...(device.model ? { model: device.model } : {}),
      })),
      scanning: true,
    };
  }

  discoverStop() {
    if (this.discovery) this.discovery.stop();
    return true;
  }

  publicStatus(status) {
    return {
      active: Boolean(status.active),
      deviceName: status.deviceName || '',
      type: status.type || 'dlna',
      playing: Boolean(status.playing),
      positionMs: Math.max(0, Math.round(status.positionMs || 0)),
      durationMs: Math.max(0, Math.round(status.durationMs || 0)),
      index: Number.isInteger(status.index) ? status.index : 0,
      volume: Number.isFinite(status.volume) ? Math.round(status.volume) : 0,
      ...(status.ended ? { ended: true } : {}),
      ...(status.message ? { message: String(status.message) } : {}),
      ...(status.firewall && typeof status.firewall === 'object'
        ? { firewall: status.firewall }
        : {}),
    };
  }

  emit(status) {
    const payload = this.publicStatus(status);
    this.lastStatus = payload;
    this.send('cast-status', payload);
  }

  async start(options) {
    const discovery = this.ensureDiscovery();
    const device = discovery.device(options.deviceId);
    if (!device) throw new Error('That cast device is no longer available');

    await this.stopActive();

    const target = device.type === 'chromecast' ? castTarget() : dlnaTarget(device.protocolInfo);
    const relay = new CastRelay({
      libraryDir: this.libraryDir,
      getDownload: this.getDownload,
    });
    await relay.setTracks(options.items, target);
    await relay.start(options.relayPort || 0);

    const state = {
      active: true,
      device,
      type: device.type,
      deviceName: device.name,
      items: options.items,
      index: options.index,
      repeat: options.repeat || 'off',
      relay,
      session: null,
      playing: false,
      positionMs: options.positionMs || 0,
      durationMs: options.items[options.index]?.durationMs || 0,
      volume: 100,
      ended: false,
    };

    const onStatus = (status) => {
      if (this.active !== state) return;
      state.playing = Boolean(status.playing);
      state.positionMs = Math.max(0, status.positionMs || 0);
      state.durationMs = Math.max(0, status.durationMs || 0);
      state.index = Number.isInteger(status.index) ? status.index : state.index;
      state.volume = Number.isFinite(status.volume) ? status.volume : state.volume;
      state.ended = Boolean(status.ended);
      this.emit({
        active: true,
        deviceName: state.deviceName,
        type: state.type,
        ...status,
      });
    };

    this.active = state;
    try {
      state.session =
        device.type === 'chromecast'
          ? new ChromecastSession({
              device,
              relay,
              items: options.items,
              index: options.index,
              positionMs: options.positionMs,
              repeat: state.repeat,
              onStatus,
              log: this.log,
            })
          : new DlnaSession({
              device,
              relay,
              items: options.items,
              index: options.index,
              positionMs: options.positionMs,
              repeat: state.repeat,
              onStatus,
              log: this.log,
            });

      // Optimistic status so the UI switches over while the receiver starts.
      this.emit({
        active: true,
        deviceName: state.deviceName,
        type: state.type,
        playing: false,
        positionMs: state.positionMs,
        durationMs: state.durationMs,
        index: state.index,
        volume: state.volume,
      });

      await state.session.start();
      // A receiver that never fetches from the relay can't reach this PC (usually a VPN such as
      // a Tailscale exit node or Mullvad blocking the local network, or the firewall).
      setTimeout(() => {
        if (this.active !== state || (relay.requestCount || 0) > 0) return;
        this.log(`cast relay got no requests from ${state.deviceName}`);
        void this.reportUnreachable(state);
      }, 15000);
      this.emit({
        active: true,
        deviceName: state.deviceName,
        type: state.type,
        playing: state.session.playing,
        positionMs: state.session.positionMs,
        durationMs: state.session.durationMs,
        index: state.session.index,
        volume: state.session.volume,
        ended: state.session.ended,
      });
      return this.lastStatus;
    } catch (error) {
      await this.stopActive();
      throw error;
    }
  }

  /**
   * The watchdog found no request from the TV. On Linux, tell the renderer when the firewall is
   * the likely cause so it can offer the one-click pkexec flow; otherwise keep the plain hint.
   */
  async reportUnreachable(state) {
    if (this.active !== state) return;
    const firewall = await this.firewallForFailure(state);
    if (this.active !== state) return;
    if (firewall) {
      await this.stop(
        `Your firewall blocks the TV. ${state.deviceName} can't reach this PC.`,
        { firewall },
      );
      return;
    }
    await this.stop(
      `${state.deviceName} couldn't reach this PC. Allow local network access in your VPN ` +
        '(Tailscale exit node, Mullvad) or open the cast relay port in the firewall.',
    );
  }

  /** Firewall details for the relay port, or null when there is nothing to offer. */
  async firewallForFailure(state) {
    if (process.platform !== 'linux' || !state.relay) return null;
    const port = state.relay.port;
    if (!Number.isInteger(port) || port < 1024 || port > 65535) return null;
    if (this.isFirewallPortAllowed(port)) return null;
    const tool = await detectFirewall();
    if (!tool) return null;
    const subnet = normalizeCidr(state.relay.address && state.relay.address.cidr);
    if (!subnet) return null;
    const deviceId = state.device && state.device.id ? String(state.device.id) : '';
    return { tool, port, subnet, ...(deviceId ? { deviceId } : {}) };
  }

  async control(options) {
    const state = this.active;
    if (!state || !state.session) throw new Error('Not casting');

    switch (options.action) {
      case 'play':
        await state.session.play();
        break;
      case 'pause':
        await state.session.pause();
        break;
      case 'seek':
        await state.session.seek(options.value);
        break;
      case 'next':
        await state.session.next();
        break;
      case 'previous':
        await state.session.previous();
        break;
      case 'skipTo':
        await state.session.skipTo(options.value);
        break;
      case 'repeat':
        state.session.setRepeat(options.repeat);
        state.repeat = options.repeat;
        break;
      case 'volume':
        await state.session.setVolume(options.value);
        break;
      case 'stop':
        await this.stop();
        return this.lastStatus;
      default:
        throw new Error('Unknown cast action');
    }

    this.emit({
      active: true,
      deviceName: state.deviceName,
      type: state.type,
      playing: state.session.playing,
      positionMs: state.session.positionMs,
      durationMs: state.session.durationMs,
      index: state.session.index,
      volume: state.session.volume,
      ended: state.session.ended,
    });
    return this.lastStatus;
  }

  async stop(message, extra) {
    const state = this.active;
    if (!state) {
      this.emit({
        active: false,
        deviceName: '',
        type: 'dlna',
        playing: false,
        positionMs: 0,
        durationMs: 0,
        index: 0,
        volume: 0,
        ...(extra && extra.firewall ? { firewall: extra.firewall } : {}),
      });
      return;
    }
    const positionMs = state.positionMs;
    const durationMs = state.durationMs;
    const index = state.index;
    const deviceName = state.deviceName;
    const type = state.type;
    await this.stopActive();
    this.emit({
      active: false,
      message,
      deviceName,
      type,
      playing: false,
      positionMs,
      durationMs,
      index,
      volume: 0,
      ...(extra && extra.firewall ? { firewall: extra.firewall } : {}),
    });
  }

  async stopActive() {
    const state = this.active;
    this.active = null;
    if (!state) return;
    try {
      if (state.session) await state.session.destroy();
    } catch (error) {
      this.log('cast session stop failed:', error && error.message ? error.message : error);
    }
    try {
      if (state.relay) state.relay.stop();
    } catch {
      // already stopped
    }
  }

  getStatus() {
    return this.lastStatus;
  }

  shutdown() {
    void this.stopActive();
    if (this.discovery) {
      this.discovery.shutdown();
      this.discovery = null;
    }
  }
}

module.exports = { CastService };
