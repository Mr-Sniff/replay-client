'use strict';

/**
 * DLNA / UPnP renderer support: description parsing, SOAP calls (AVTransport,
 * RenderingControl, ConnectionManager) and a session that plays the relay URLs.
 */

const { net } = require('electron');

const AV_TRANSPORT = 'urn:schemas-upnp-org:service:AVTransport:1';
const RENDERING_CONTROL = 'urn:schemas-upnp-org:service:RenderingControl:1';
const CONNECTION_MANAGER = 'urn:schemas-upnp-org:service:ConnectionManager:1';

function decodeXml(value) {
  return String(value || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&');
}

function xmlEscape(value) {
  return String(value == null ? '' : value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function xmlText(xml, tag) {
  if (!xml) return null;
  const escaped = String(tag).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(
    `<(?:[A-Za-z0-9]+:)?${escaped}[^>]*>([\\s\\S]*?)</(?:[A-Za-z0-9]+:)?${escaped}>`,
    'i',
  );
  const match = pattern.exec(xml);
  return match ? decodeXml(match[1]).trim() : null;
}

async function fetchText(url, timeoutMs = 5000) {
  try {
    const response = await net.fetch(url, {
      headers: { Accept: 'text/xml, application/xml, */*' },
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok || !response.body) return null;
    return await response.text();
  } catch {
    return null;
  }
}

function soapEnvelope(inner) {
  return (
    '<?xml version="1.0" encoding="utf-8"?>' +
    '<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" ' +
    's:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/">' +
    `<s:Body>${inner}</s:Body></s:Envelope>`
  );
}

async function soapRequest(controlUrl, serviceType, action, inner, timeoutMs = 6000) {
  try {
    const response = await net.fetch(controlUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'text/xml; charset="utf-8"',
        SOAPACTION: `"${serviceType}#${action}"`,
      },
      body: soapEnvelope(inner),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      console.warn(`[cast dlna] ${action} failed: HTTP ${response.status}`, controlUrl);
      return null;
    }
    return await response.text();
  } catch (error) {
    console.warn(`[cast dlna] ${action} failed:`, error && error.message ? error.message : error);
    return null;
  }
}

async function fetchProtocolInfo(controlUrl) {
  if (!controlUrl) return '';
  const response = await soapRequest(
    controlUrl,
    CONNECTION_MANAGER,
    'GetProtocolInfo',
    `<u:GetProtocolInfo xmlns:u="${CONNECTION_MANAGER}"/>`,
  );
  const sink = xmlText(response, 'Sink');
  return sink ? decodeXml(sink).trim() : '';
}

function resolveUrl(base, value) {
  try {
    return new URL(value, base).toString();
  } catch {
    return value;
  }
}

/** Parse a UPnP device description into everything needed to control its AVTransport. */
async function parseDescription(xml, location) {
  if (!xml) return null;
  const friendlyName = xmlText(xml, 'friendlyName') || '';
  const modelName = xmlText(xml, 'modelName') || '';
  const udn = xmlText(xml, 'UDN') || '';
  const urlBase = xmlText(xml, 'URLBase') || '';

  const services = [];
  const blocks = xml.match(/<service\b[\s\S]*?<\/service>/gi) || [];
  for (const block of blocks) {
    const type = xmlText(block, 'serviceType');
    const control = xmlText(block, 'controlURL');
    if (type && control) services.push({ type, control });
  }
  const av = services.find((service) => service.type.includes(':AVTransport:'));
  if (!av) return null;
  const rendering = services.find((service) => service.type.includes(':RenderingControl:'));
  const connection = services.find((service) => service.type.includes(':ConnectionManager:'));

  const base = urlBase ? resolveUrl(location, urlBase) : location;
  const avTransportUrl = resolveUrl(base, av.control);
  const renderingControlUrl = rendering ? resolveUrl(base, rendering.control) : null;
  const connectionManagerUrl = connection ? resolveUrl(base, connection.control) : null;
  const protocolInfo = await fetchProtocolInfo(connectionManagerUrl);

  return {
    id: udn || location,
    name: friendlyName || modelName || 'DLNA renderer',
    model: modelName || undefined,
    location,
    avTransportUrl,
    renderingControlUrl,
    connectionManagerUrl,
    protocolInfo,
  };
}

function parseUpnpTime(value) {
  if (!value) return -1;
  const text = String(value).trim();
  if (text === 'NOT_IMPLEMENTED') return -1;
  if (text === '00:00:00') return 0;
  const parts = text.split(':');
  if (parts.length < 2 || parts.length > 3) return -1;
  const hours = parts.length === 3 ? Number(parts[0]) : 0;
  const minutes = Number(parts[parts.length - 2]);
  const seconds = Number(parts[parts.length - 1]);
  if (![hours, minutes, seconds].every(Number.isFinite)) return -1;
  return Math.round((hours * 3600 + minutes * 60 + seconds) * 1000);
}

function formatUpnpTime(ms) {
  const total = Math.max(0, Math.floor(ms / 1000));
  const h = String(Math.floor(total / 3600)).padStart(2, '0');
  const m = String(Math.floor((total % 3600) / 60)).padStart(2, '0');
  const s = String(total % 60).padStart(2, '0');
  return `${h}:${m}:${s}`;
}

function didl(item, uri, art, mime) {
  let xml =
    '<DIDL-Lite xmlns="urn:schemas-upnp-org:metadata-1-0/DIDL-Lite/" ' +
    'xmlns:dc="http://purl.org/dc/elements/1.1/" ' +
    'xmlns:upnp="urn:schemas-upnp-org:metadata-1-0/upnp/">' +
    `<item id="${xmlEscape(item.id)}" parentID="0" restricted="1">` +
    `<dc:title>${xmlEscape(item.title)}</dc:title>` +
    `<dc:creator>${xmlEscape(item.artist)}</dc:creator>` +
    `<upnp:artist>${xmlEscape(item.artist)}</upnp:artist>` +
    `<upnp:album>${xmlEscape(item.album)}</upnp:album>`;
  if (art) xml += `<upnp:albumArtURI>${xmlEscape(art)}</upnp:albumArtURI>`;
  xml +=
    '<upnp:class>object.item.audioItem.musicTrack</upnp:class>' +
    `<res protocolInfo="http-get:*:${xmlEscape(mime)}:*">${xmlEscape(uri)}</res>` +
    '</item></DIDL-Lite>';
  return xml;
}

class DlnaSession {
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
    this.startedPlaying = false;
    this.stopping = false;
    this.advancing = false;
    this.timer = null;
    this.volume = 100;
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
    const volume = await this.readVolume();
    if (volume >= 0) this.volume = volume;
    await this.load(this.index, this.positionMs, true);
    this.schedulePoll();
  }

  async readVolume() {
    const url = this.device.renderingControlUrl;
    if (!url) return -1;
    const response = await soapRequest(
      url,
      RENDERING_CONTROL,
      'GetVolume',
      `<u:GetVolume xmlns:u="${RENDERING_CONTROL}">` +
        '<InstanceID>0</InstanceID><Channel>Master</Channel></u:GetVolume>',
    );
    const value = response ? Number(xmlText(response, 'CurrentVolume')) : NaN;
    return Number.isFinite(value) ? Math.max(0, Math.min(100, value)) : -1;
  }

  async load(index, positionMs, autoplay) {
    const item = this.items[index];
    if (!item) throw new Error('cast queue is empty');
    this.index = index;
    this.positionMs = Math.max(0, positionMs || 0);
    this.durationMs = item.durationMs || 0;
    this.ended = false;
    this.startedPlaying = false;
    this.playing = false;

    const uri = this.relay.trackUrl(item.id);
    const art = this.relay.coverUrl(item.id);
    const mime = this.relay.mimeFor(item.id);
    const uriOk = await this.setUri(uri, didl(item, uri, art, mime));
    if (!uriOk) throw new Error(`Could not reach ${this.device.name}`);
    if (this.positionMs > 0) await this.seekOnly(this.positionMs);
    if (autoplay) await this.playOnly();
    this.emit();
  }

  setUri(uri, metadata) {
    return soapRequest(
      this.device.avTransportUrl,
      AV_TRANSPORT,
      'SetAVTransportURI',
      `<u:SetAVTransportURI xmlns:u="${AV_TRANSPORT}">` +
        '<InstanceID>0</InstanceID>' +
        `<CurrentURI>${xmlEscape(uri)}</CurrentURI>` +
        `<CurrentURIMetaData>${xmlEscape(metadata)}</CurrentURIMetaData>` +
        '</u:SetAVTransportURI>',
    ).then((response) => response !== null);
  }

  rendererAction(action, extra = '') {
    return soapRequest(
      this.device.avTransportUrl,
      AV_TRANSPORT,
      action,
      `<u:${action} xmlns:u="${AV_TRANSPORT}">` +
        `<InstanceID>0</InstanceID>${extra}</u:${action}>`,
    ).then((response) => response !== null);
  }

  playOnly() {
    return this.rendererAction('Play', '<Speed>1</Speed>');
  }

  seekOnly(positionMs) {
    return this.rendererAction(
      'Seek',
      `<Unit>REL_TIME</Unit><Target>${formatUpnpTime(positionMs)}</Target>`,
    );
  }

  async play() {
    if (this.ended) {
      await this.load(this.index, 0, true);
      return;
    }
    await this.playOnly();
    this.playing = true;
    this.emit();
    this.schedulePoll();
  }

  async pause() {
    await this.rendererAction('Pause');
    this.playing = false;
    this.emit();
  }

  async seek(positionMs) {
    const target = Math.max(0, Math.min(this.durationMs || positionMs, positionMs));
    await this.seekOnly(target);
    this.positionMs = target;
    this.emit();
  }

  async next() {
    const next = this.index + 1;
    if (next < this.items.length) await this.load(next, 0, this.playing);
    else if (this.repeat === 'all' && this.items.length) await this.load(0, 0, this.playing);
    else {
      this.ended = true;
      this.playing = false;
      this.emit();
    }
  }

  async previous() {
    if (this.index > 0) await this.load(this.index - 1, 0, this.playing);
    else await this.load(0, 0, this.playing);
  }

  async skipTo(index) {
    const target = Math.max(0, Math.min(this.items.length - 1, index));
    await this.load(target, 0, this.playing);
  }

  setRepeat(mode) {
    if (mode === 'off' || mode === 'all' || mode === 'one') this.repeat = mode;
  }

  async setVolume(volume) {
    this.volume = Math.max(0, Math.min(100, Math.round(volume)));
    const url = this.device.renderingControlUrl;
    if (!url) return;
    await soapRequest(
      url,
      RENDERING_CONTROL,
      'SetVolume',
      `<u:SetVolume xmlns:u="${RENDERING_CONTROL}">` +
        '<InstanceID>0</InstanceID><Channel>Master</Channel>' +
        `<DesiredVolume>${this.volume}</DesiredVolume></u:SetVolume>`,
    );
    this.emit();
  }

  async position() {
    const response = await soapRequest(
      this.device.avTransportUrl,
      AV_TRANSPORT,
      'GetPositionInfo',
      `<u:GetPositionInfo xmlns:u="${AV_TRANSPORT}">` +
        '<InstanceID>0</InstanceID></u:GetPositionInfo>',
    );
    if (!response) return null;
    return {
      positionMs: parseUpnpTime(xmlText(response, 'RelTime')),
      durationMs: parseUpnpTime(xmlText(response, 'TrackDuration')),
    };
  }

  async transportState() {
    const response = await soapRequest(
      this.device.avTransportUrl,
      AV_TRANSPORT,
      'GetTransportInfo',
      `<u:GetTransportInfo xmlns:u="${AV_TRANSPORT}">` +
        '<InstanceID>0</InstanceID></u:GetTransportInfo>',
    );
    if (!response) return null;
    return (xmlText(response, 'CurrentTransportState') || '').toUpperCase();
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
    if (this.stopping) return;
    const [position, transport] = await Promise.all([this.position(), this.transportState()]);
    if (this.stopping) return;
    if (position) {
      if (position.durationMs > 0) this.durationMs = position.durationMs;
      if (position.positionMs >= 0) this.positionMs = position.positionMs;
    }

    const playing = transport === 'PLAYING';
    if (playing) {
      this.startedPlaying = true;
      this.playing = true;
    } else if (transport === 'PAUSED' || transport === 'PAUSED_PLAYBACK') {
      this.playing = false;
    }

    if (!this.advancing && this.startedPlaying) {
      const stopped = transport === 'STOPPED' || transport === 'NO_MEDIA_PRESENT';
      const nearEnd =
        this.durationMs > 0 && this.positionMs >= this.durationMs - 1500;
      if (stopped || nearEnd) {
        this.advancing = true;
        try {
          await this.advance();
        } catch (error) {
          this.log('dlna advance failed:', error && error.message ? error.message : error);
          this.playing = false;
        } finally {
          this.advancing = false;
        }
      }
    }

    this.emit();
    if (!this.stopping) this.schedulePoll();
  }

  async advance() {
    this.startedPlaying = false;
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
  }

  async stop() {
    this.stopping = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    await this.rendererAction('Stop');
    this.playing = false;
  }

  async destroy() {
    await this.stop();
  }
}

module.exports = {
  DlnaSession,
  parseDescription,
  fetchProtocolInfo,
  soapRequest,
  xmlText,
  decodeXml,
  resolveUrl,
  AV_TRANSPORT,
  RENDERING_CONTROL,
  CONNECTION_MANAGER,
};
