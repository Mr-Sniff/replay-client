'use strict';

/**
 * Cast device discovery: Chromecasts via mDNS (_googlecast._tcp.local) and DLNA renderers via an
 * SSDP M-SEARCH. Scans run only while the "Play on" sheet is open, capped at 15 s, but known
 * devices are kept between scans.
 */

const dgram = require('node:dgram');
const dns = require('node:dns');
const { net } = require('electron');
const multicastDns = require('multicast-dns');
const { pickLanAddress } = require('./relay');
const { parseDescription } = require('./dlna');

const SSDP_ADDRESS = '239.255.255.250';
const SSDP_PORT = 1900;
const SSDP_SEARCH = Buffer.from(
  'M-SEARCH * HTTP/1.1\r\n' +
    `HOST: ${SSDP_ADDRESS}:${SSDP_PORT}\r\n` +
    'MAN: "ssdp:discover"\r\n' +
    'MX: 2\r\n' +
    'ST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n' +
    'USER-AGENT: ReplayPlayer/desktop\r\n\r\n',
  'utf8',
);

function stripDot(value) {
  return String(value || '').replace(/\.$/, '').toLowerCase();
}

function ssdpHeader(text, name) {
  for (const line of String(text).split(/\r?\n/)) {
    const colon = line.indexOf(':');
    if (colon <= 0) continue;
    if (line.slice(0, colon).trim().toLowerCase() === name) {
      return line.slice(colon + 1).trim();
    }
  }
  return null;
}

function txtMap(record) {
  const out = {};
  const list = Array.isArray(record.data) ? record.data : [record.data];
  for (const entry of list) {
    const text = Buffer.isBuffer(entry) ? entry.toString('utf8') : String(entry || '');
    const eq = text.indexOf('=');
    if (eq <= 0) continue;
    out[text.slice(0, eq).toLowerCase()] = text.slice(eq + 1);
  }
  return out;
}

class CastDiscovery {
  /**
   * @param {{ onDevices: (devices: any[], scanning: boolean) => void, log?: Function }} options
   */
  constructor(options) {
    this.onDevices = options.onDevices;
    this.log = options.log || (() => {});
    this.scanning = false;
    this.scanTimer = null;
    this.chromecasts = new Map();
    this.dlna = new Map();
    this.mdns = null;
    this.mdnsQueryTimer = null;
    this.mdnsRecords = new Map();
    this.mdnsAddresses = new Map();
    this.ssdpSocket = null;
    this.ssdpTimers = [];
    this.ssdpLocations = new Set();
    this.pendingDescriptions = new Set();
  }

  list() {
    return [...this.chromecasts.values(), ...this.dlna.values()];
  }

  emit() {
    this.onDevices(this.list(), this.scanning);
  }

  device(id) {
    return this.chromecasts.get(id) || this.dlna.get(id) || null;
  }

  start() {
    if (this.scanning) {
      this.emit();
      return this.list();
    }
    this.scanning = true;
    this.emit();
    this.startChromecast();
    this.startDlna();
    this.scanTimer = setTimeout(() => this.stop(), 15_000);
    if (this.scanTimer.unref) this.scanTimer.unref();
    return this.list();
  }

  stop() {
    this.scanning = false;
    if (this.scanTimer) {
      clearTimeout(this.scanTimer);
      this.scanTimer = null;
    }
    this.stopChromecast();
    this.stopDlna();
    this.emit();
  }

  shutdown() {
    this.stop();
    this.chromecasts.clear();
    this.dlna.clear();
  }

  /* ---------------------------------------------------------------- */
  /* Chromecast (mDNS)                                                */
  /* ---------------------------------------------------------------- */

  startChromecast() {
    if (this.mdns) return;
    let mdns;
    try {
      mdns = multicastDns();
    } catch (error) {
      this.log('mdns unavailable:', error && error.message ? error.message : error);
      return;
    }
    this.mdns = mdns;
    mdns.on('response', (packet) => this.handleDns(packet));
    mdns.on('error', (error) => {
      this.log('mdns error:', error && error.message ? error.message : error);
    });
    const query = () => {
      if (!this.scanning || !this.mdns) return;
      try {
        mdns.query([{ name: '_googlecast._tcp.local', type: 'PTR' }]);
      } catch {
        // socket not ready yet; the next tick retries
      }
    };
    query();
    this.mdnsQueryTimer = setInterval(query, 2000);
    if (this.mdnsQueryTimer.unref) this.mdnsQueryTimer.unref();
  }

  stopChromecast() {
    if (this.mdnsQueryTimer) {
      clearInterval(this.mdnsQueryTimer);
      this.mdnsQueryTimer = null;
    }
    if (this.mdns) {
      try {
        this.mdns.destroy();
      } catch {
        // already closed
      }
      this.mdns = null;
    }
    this.mdnsRecords.clear();
    this.mdnsAddresses.clear();
  }

  handleDns(packet) {
    if (!this.scanning) return;
    const records = [
      ...(packet.answers || []),
      ...(packet.additionals || []),
      ...(packet.authorities || []),
    ];
    let touched = false;
    for (const record of records) {
      const name = stripDot(record.name);
      if (record.type === 'PTR' && name === '_googlecast._tcp.local') {
        const instance = stripDot(record.data);
        if (instance) {
          this.recordFor(instance);
          touched = true;
        }
        continue;
      }
      if (record.type === 'SRV') {
        const entry = this.recordFor(name);
        const data = record.data || {};
        entry.target = stripDot(data.target);
        entry.port = Number(data.port) || 8009;
        touched = true;
        continue;
      }
      if (record.type === 'TXT') {
        const entry = this.recordFor(name);
        entry.txt = { ...entry.txt, ...txtMap(record) };
        touched = true;
        continue;
      }
      if (record.type === 'A' || record.type === 'AAAA') {
        if (name) {
          this.mdnsAddresses.set(name, String(record.data || ''));
          touched = true;
        }
      }
    }
    if (touched) this.syncChromecasts();
  }

  recordFor(instance) {
    let entry = this.mdnsRecords.get(instance);
    if (!entry) {
      entry = { instance, txt: {}, target: '', port: 8009 };
      this.mdnsRecords.set(instance, entry);
    }
    return entry;
  }

  syncChromecasts() {
    let changed = false;
    for (const entry of this.mdnsRecords.values()) {
      if (!entry.target) continue;
      let host = this.mdnsAddresses.get(entry.target) || '';
      if (!host) {
        // Some responders put the A record in a later packet; keep the device when the target is
        // already an IP literal.
        if (/^\d{1,3}(\.\d{1,3}){3}$/.test(entry.target)) host = entry.target;
      }
      if (!host) {
        this.lookupFallback(entry);
        continue;
      }
      const id = entry.txt.id || entry.instance;
      const name = entry.txt.fn || entry.instance.split('.')[0] || 'Chromecast';
      const model = entry.txt.md || undefined;
      const next = { id, name, type: 'chromecast', model, host, port: entry.port || 8009 };
      const previous = this.chromecasts.get(id);
      if (!previous || previous.host !== next.host || previous.name !== next.name || previous.model !== next.model) {
        this.chromecasts.set(id, next);
        changed = true;
      }
    }
    if (changed) this.emit();
  }

  lookupFallback(entry) {
    if (!entry.target || entry.lookupPending) return;
    entry.lookupPending = true;
    if (this.mdns) {
      try {
        this.mdns.query([{ name: entry.target, type: 'A' }]);
      } catch {
        // ignore; try the system resolver below
      }
    }
    dns.lookup(entry.target, { family: 4 }, (error, address) => {
      entry.lookupPending = false;
      if (error || !address || !this.scanning) return;
      this.mdnsAddresses.set(entry.target, address);
      this.syncChromecasts();
    });
  }

  /* ---------------------------------------------------------------- */
  /* DLNA (SSDP)                                                      */
  /* ---------------------------------------------------------------- */

  startDlna() {
    if (this.ssdpSocket) return;
    const socket = dgram.createSocket({ type: 'udp4', reuseAddr: true });
    this.ssdpSocket = socket;
    socket.on('message', (message) => this.handleSsdp(message));
    socket.on('error', (error) => {
      this.log('ssdp error:', error && error.message ? error.message : error);
    });
    socket.bind(0, () => {
      const lan = pickLanAddress();
      if (lan) {
        try {
          socket.setMulticastInterface(lan.address);
        } catch {
          // some platforms refuse; the default route still works
        }
      }
      try {
        socket.setMulticastTTL(2);
      } catch {
        // ignore
      }
      const send = () => {
        if (!this.scanning || !this.ssdpSocket) return;
        try {
          socket.send(SSDP_SEARCH, SSDP_PORT, SSDP_ADDRESS, () => {});
        } catch {
          // socket closed
        }
      };
      send();
      this.ssdpTimers.push(setTimeout(send, 300));
      this.ssdpTimers.push(setTimeout(send, 900));
      for (const timer of this.ssdpTimers) if (timer.unref) timer.unref();
    });
  }

  stopDlna() {
    for (const timer of this.ssdpTimers) clearTimeout(timer);
    this.ssdpTimers = [];
    if (this.ssdpSocket) {
      try {
        this.ssdpSocket.close();
      } catch {
        // already closed
      }
      this.ssdpSocket = null;
    }
    this.ssdpLocations.clear();
    this.pendingDescriptions.clear();
  }

  handleSsdp(message) {
    if (!this.scanning) return;
    const text = message.toString('utf8');
    const location = ssdpHeader(text, 'location');
    if (!location || this.ssdpLocations.has(location)) return;
    this.ssdpLocations.add(location);
    void this.loadDlna(location);
  }

  async loadDlna(location) {
    if (this.pendingDescriptions.has(location)) return;
    this.pendingDescriptions.add(location);
    try {
      const response = await net.fetch(location, {
        headers: { Accept: 'text/xml, application/xml, */*' },
        signal: AbortSignal.timeout(4000),
      });
      if (!response.ok) return;
      const xml = await response.text();
      const device = await parseDescription(xml, location);
      if (!device || !this.scanning) return;
      const publicDevice = {
        id: device.id,
        name: device.name,
        type: 'dlna',
        model: device.model,
        // internal fields, stripped when emitted to the renderer by service.js
        location: device.location,
        avTransportUrl: device.avTransportUrl,
        renderingControlUrl: device.renderingControlUrl,
        connectionManagerUrl: device.connectionManagerUrl,
        protocolInfo: device.protocolInfo,
      };
      const previous = this.dlna.get(device.id);
      this.dlna.set(device.id, publicDevice);
      if (!previous) this.emit();
    } catch (error) {
      this.log('dlna description failed:', error && error.message ? error.message : error);
    } finally {
      this.pendingDescriptions.delete(location);
    }
  }
}

module.exports = { CastDiscovery, SSDP_ADDRESS, SSDP_PORT };
