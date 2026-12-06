'use strict';

/**
 * LAN relay for casting.
 *
 * Cast devices (Chromecast, DLNA renderers) cannot reach a Navidrome that only lives on Tailscale,
 * so the desktop app relays the bytes: a small HTTP server bound to the active LAN IPv4 serves
 * downloaded files from userData/library when possible and otherwise proxies the track's stream
 * URL (forwarding Range requests). Only the token path of the relay is reachable.
 */

const http = require('node:http');
const fs = require('node:fs');
const fsp = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { net } = require('electron');

const MIME_BY_SUFFIX = {
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  mp4: 'audio/mp4',
  alac: 'audio/mp4',
  aac: 'audio/aac',
  flac: 'audio/flac',
  ogg: 'audio/ogg',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  wav: 'audio/wav',
  wave: 'audio/wav',
  wma: 'audio/x-ms-wma',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  gif: 'image/gif',
  avif: 'image/avif',
};

const SUFFIX_BY_MIME = {
  'audio/mpeg': 'mp3',
  'audio/mp3': 'mp3',
  'audio/mp4': 'm4a',
  'audio/aac': 'aac',
  'audio/flac': 'flac',
  'audio/x-flac': 'flac',
  'audio/ogg': 'ogg',
  'audio/opus': 'opus',
  'audio/x-opus': 'opus',
  'audio/wav': 'wav',
  'audio/x-wav': 'wav',
  'audio/x-ms-wma': 'wma',
};

const IMAGE_RE = /^image\//i;

/** Used when the user has not pinned a port; a fixed port is much easier to allow in a firewall. */
const DEFAULT_PORT = 45000;

/**
 * Sent to Chromecast/Google TV as-is: MP3 only. TVs with Cast built in often can't decode FLAC
 * (hi-res especially) or ALAC, so everything else is transcoded to MP3 320 by the server.
 */
const CAST_SUFFIXES = new Set(['mp3']);

function castTarget() {
  return {
    kind: 'chromecast',
    supportsSuffix(suffix) {
      return CAST_SUFFIXES.has(String(suffix || '').toLowerCase());
    },
    fallbackFormat: 'mp3',
  };
}

/** A DLNA renderer's decodable formats, parsed from ConnectionManager GetProtocolInfo. */
function dlnaTarget(protocolInfo) {
  const text = String(protocolInfo || '');
  const has = (token) => text.toLowerCase().includes(token);
  const known = text.trim().length > 0;
  const supports = {
    flac: has('audio/flac') || has('audio/x-flac'),
    ogg: has('audio/ogg') || has('audio/opus') || has('audio/x-opus'),
    mp4: has('audio/mp4') || has('audio/aac') || has('audio/x-m4a'),
    wav: has('audio/wav') || has('audio/x-wav'),
    // A renderer that did not answer GetProtocolInfo usually still handles MP3.
    mp3: !known || has('audio/mpeg') || has('audio/mp3'),
  };
  return {
    kind: 'dlna',
    supportsSuffix(suffix) {
      switch (String(suffix || '').toLowerCase()) {
        case 'flac':
          return supports.flac;
        case 'ogg':
        case 'oga':
        case 'opus':
          return supports.ogg;
        case 'mp4':
        case 'm4a':
        case 'aac':
        case 'alac':
          return supports.mp4;
        case 'wav':
        case 'wave':
          return supports.wav;
        case 'mp3':
          return supports.mp3;
        default:
          return false;
      }
    },
    get fallbackFormat() {
      if (supports.mp3) return 'mp3';
      if (supports.flac) return 'flac';
      if (supports.ogg) return 'opus';
      return 'mp3';
    },
  };
}

function mimeFor(suffix) {
  return MIME_BY_SUFFIX[String(suffix || '').toLowerCase()] || 'application/octet-stream';
}

/** Best-effort original suffix from an explicit suffix, a MIME type, or the stream URL. */
function suffixOf(track) {
  const explicit = String(track.suffix || '').toLowerCase();
  if (explicit) return explicit;
  const mime = String(track.contentType || '').split(';')[0].trim().toLowerCase();
  if (SUFFIX_BY_MIME[mime]) return SUFFIX_BY_MIME[mime];
  for (const candidate of [track.streamUrl, track.transcodeUrl]) {
    if (!candidate) continue;
    try {
      const url = new URL(candidate);
      const ext = /\.([a-z0-9]{1,6})$/i.exec(url.pathname);
      if (ext) return ext[1].toLowerCase();
      const format = url.searchParams.get('format');
      if (format) return format.toLowerCase();
    } catch {
      // ignore malformed URLs; the caller validated them
    }
  }
  return '';
}

function isTailscale(address) {
  // 100.64.0.0/10, the carrier-grade NAT range Tailscale uses.
  const parts = address.split('.').map(Number);
  return parts.length === 4 && parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127;
}

function isLinkLocal(address) {
  return address.startsWith('169.254.') || address.startsWith('127.') || address === '0.0.0.0';
}

/** Prefix length of a dotted IPv4 netmask, or -1 when it is not a contiguous mask. */
function netmaskToPrefix(mask) {
  const parts = String(mask || '').split('.').map(Number);
  if (parts.length !== 4 || parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) {
    return -1;
  }
  const value = (((parts[0] << 24) | (parts[1] << 16) | (parts[2] << 8) | parts[3]) >>> 0);
  let prefix = 0;
  for (let bit = 31; bit >= 0; bit--) {
    if ((value & (1 << bit)) === 0) break;
    prefix++;
  }
  return prefix;
}

const VIRTUAL_IFACE_RE =
  /^(lo|docker|br-|veth|virbr|vmnet|vboxnet|tap|tun|utun|wg|tailscale|zt|ham|podman|cni|cali|flannel|kube|dummy|ifb|bond|bridge)/i;
const PHYSICAL_IFACE_RE = /^(en|eth|wlan|wl|eno|enp|ens|wlp|wlo)/i;

/**
 * The LAN IPv4 the relay should bind to. Tailscale (100.64/10), link-local and virtual bridge
 * addresses are skipped; Wi-Fi/Ethernet interfaces win over anything else.
 */
function pickLanAddress() {
  const candidates = [];
  for (const [name, addresses] of Object.entries(os.networkInterfaces())) {
    if (!addresses) continue;
    if (VIRTUAL_IFACE_RE.test(name)) continue;
    for (const entry of addresses) {
      const family = typeof entry.family === 'string' ? entry.family : String(entry.family);
      if (family !== 'IPv4' && family !== '4') continue;
      if (entry.internal || isLinkLocal(entry.address) || isTailscale(entry.address)) continue;
      let score = 0;
      if (PHYSICAL_IFACE_RE.test(name)) score += 4;
      if (entry.address.startsWith('192.168.')) score += 3;
      else if (entry.address.startsWith('10.')) score += 2;
      else if (/^172\.(1[6-9]|2\d|3[01])\./.test(entry.address)) score += 1;
      const prefix = netmaskToPrefix(entry.netmask);
      candidates.push({
        name,
        address: entry.address,
        cidr: entry.cidr || (prefix >= 0 ? `${entry.address}/${prefix}` : ''),
        score,
      });
    }
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] || null;
}

function parseRangeHeader(header, total) {
  if (typeof header !== 'string' || !header.startsWith('bytes=')) return null;
  const spec = header.slice(6).split(',')[0].trim();
  if (!spec) return null;
  const dash = spec.indexOf('-');
  if (dash < 0) return null;
  const startText = spec.slice(0, dash).trim();
  const endText = spec.slice(dash + 1).trim();
  let start;
  let end;
  if (startText === '') {
    const suffix = Number(endText);
    if (!Number.isFinite(suffix) || suffix <= 0) return null;
    start = Math.max(0, total - suffix);
    end = total - 1;
  } else {
    start = Number(startText);
    end = endText === '' ? total - 1 : Math.min(Number(endText), total - 1);
  }
  if (!Number.isFinite(start) || !Number.isFinite(end)) return null;
  if (start < 0 || start >= total || end < start) return null;
  return { start, end };
}

class CastRelay {
  /**
   * @param {{ libraryDir: () => string, getDownload: (id: string) => any }} options
   */
  constructor(options) {
    this.libraryDir = options.libraryDir;
    this.getDownload = options.getDownload;
    this.server = null;
    this.sockets = new Set();
    this.token = crypto.randomBytes(24).toString('hex');
    this.baseUrl = null;
    this.address = null;
    this.tracks = new Map();
    this.resolved = new Map();
    this.target = castTarget();
    this.port = 0;
  }

  async setTracks(items, target) {
    this.target = target;
    this.tracks = new Map(items.map((item) => [item.id, item]));
    this.resolved = new Map();
    await Promise.all(
      items.map(async (item) => {
        this.resolved.set(item.id, await this.resolveTrack(item));
      }),
    );
  }

  async resolveTrack(track) {
    const directory = this.libraryDir();
    const entry = this.getDownload(track.id);
    const localSuffix = entry && entry.file ? path.extname(entry.file).slice(1).toLowerCase() : '';
    if (entry && entry.file) {
      const file = path.join(directory, entry.file);
      try {
        const stat = await fsp.stat(file);
        if (stat.isFile() && this.target.supportsSuffix(localSuffix)) {
          return { kind: 'file', file, mime: mimeFor(localSuffix) };
        }
      } catch {
        // index entry without a file: fall through to the stream
      }
    }

    const original = suffixOf(track);
    if (track.streamUrl && original && this.target.supportsSuffix(original)) {
      return { kind: 'proxy', url: track.streamUrl, mime: mimeFor(original) };
    }
    if (track.transcodeUrl) {
      return { kind: 'proxy', url: track.transcodeUrl, mime: 'audio/mpeg' };
    }
    if (track.streamUrl) {
      return { kind: 'proxy', url: track.streamUrl, mime: track.contentType || mimeFor(original) };
    }
    if (entry && entry.file) {
      const file = path.join(directory, entry.file);
      return { kind: 'file', file, mime: mimeFor(localSuffix) };
    }
    return null;
  }

  /** Start the server on the LAN interface. port 0 uses the fixed default (45000) with a random
   *  fallback when it is taken; any other port is used as-is. */
  async start(port = 0) {
    this.stop();
    const lan = pickLanAddress();
    if (!lan) throw new Error('Not on a LAN: no Wi-Fi or Ethernet IPv4 address found');
    const requested = Number.isInteger(port) && port >= 0 && port <= 65535 ? port : 0;

    const listen = (listenPort) =>
      new Promise((resolve, reject) => {
        const server = http.createServer((req, res) => {
          this.handle(req, res).catch((error) => {
            console.error('[cast relay] request failed:', error && error.message ? error.message : error);
            if (!res.headersSent) {
              res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
              res.end('Relay error');
            } else {
              res.destroy();
            }
          });
        });
        server.requestTimeout = 0;
        server.headersTimeout = 60_000;
        server.keepAliveTimeout = 5_000;
        server.on('connection', (socket) => {
          this.sockets.add(socket);
          socket.on('close', () => this.sockets.delete(socket));
        });

        const onError = (error) => {
          server.off('listening', onListening);
          try {
            server.close();
          } catch {
            // never listened
          }
          reject(
            error && error.code === 'EADDRINUSE'
              ? new Error(`Cast relay port ${listenPort} is already in use`)
              : error,
          );
        };
        const onListening = () => {
          server.off('error', onError);
          const bound = server.address();
          resolve({
            server,
            port: typeof bound === 'object' && bound ? bound.port : listenPort,
          });
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(listenPort, lan.address);
      });

    let listening;
    if (requested === 0) {
      try {
        listening = await listen(DEFAULT_PORT);
      } catch (error) {
        console.warn(
          `[cast relay] port ${DEFAULT_PORT} unavailable (${error && error.message ? error.message : error}), using a random port`,
        );
        listening = await listen(0);
      }
    } else {
      listening = await listen(requested);
    }

    this.server = listening.server;
    this.address = lan;
    this.port = listening.port;
    this.baseUrl = `http://${lan.address}:${this.port}/${this.token}`;
    console.log(`[cast relay] http://${lan.address}:${this.port}/… on ${lan.name}`);
    return this.baseUrl;
  }

  stop() {
    for (const socket of this.sockets) {
      try {
        socket.destroy();
      } catch {
        // already closed
      }
    }
    this.sockets.clear();
    if (this.server) {
      try {
        this.server.close();
      } catch {
        // already closed
      }
      this.server = null;
    }
    this.baseUrl = null;
  }

  trackUrl(id) {
    return this.baseUrl ? `${this.baseUrl}/track/${encodeURIComponent(id)}` : '';
  }

  coverUrl(id) {
    return this.baseUrl ? `${this.baseUrl}/cover/${encodeURIComponent(id)}` : null;
  }

  mimeFor(id) {
    const resolved = this.resolved.get(id);
    return resolved ? resolved.mime : 'audio/mpeg';
  }

  async handle(req, res) {
    this.requestCount = (this.requestCount || 0) + 1;
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
      res.end('Method not allowed');
      return;
    }
    let pathname;
    try {
      pathname = new URL(req.url || '/', 'http://relay').pathname;
    } catch {
      res.writeHead(400).end('Bad request');
      return;
    }
    const segments = pathname.replace(/^\/+/, '').split('/');
    if (segments.length < 3 || segments[0] !== this.token) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    let id;
    try {
      id = decodeURIComponent(segments[2]);
    } catch {
      res.writeHead(400).end('Bad request');
      return;
    }
    const track = this.tracks.get(id);
    if (!track) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }

    if (segments[1] === 'track') {
      const resolved = this.resolved.get(id);
      if (!resolved) {
        res.writeHead(404).end('Not found');
        return;
      }
      if (resolved.kind === 'file') await this.serveFile(req, res, resolved.file, resolved.mime);
      else await this.proxy(req, res, resolved.url, resolved.mime);
      return;
    }

    if (segments[1] === 'cover') {
      await this.serveCover(req, res, track);
      return;
    }

    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Not found');
  }

  async serveCover(req, res, track) {
    const entry = this.getDownload(track.id);
    if (entry && entry.cover) {
      const file = path.join(this.libraryDir(), entry.cover);
      try {
        const stat = await fsp.stat(file);
        if (stat.isFile()) {
          await this.serveFile(req, res, file, MIME_BY_SUFFIX[path.extname(file).slice(1).toLowerCase()] || 'image/jpeg');
          return;
        }
      } catch {
        // fall through to the remote cover
      }
    }
    if (!track.coverUrl) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    await this.proxy(req, res, track.coverUrl, 'image/jpeg');
  }

  async serveFile(req, res, filePath, mime) {
    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    if (!stat.isFile()) {
      res.writeHead(404).end('Not found');
      return;
    }
    const total = stat.size;
    const headOnly = req.method === 'HEAD';
    const baseHeaders = {
      'Content-Type': mime,
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*',
    };
    const range = parseRangeHeader(req.headers.range, total);
    if (range) {
      const length = range.end - range.start + 1;
      res.writeHead(206, {
        ...baseHeaders,
        'Content-Length': String(length),
        'Content-Range': `bytes ${range.start}-${range.end}/${total}`,
      });
      if (headOnly) {
        res.end();
        return;
      }
      this.pipe(fs.createReadStream(filePath, { start: range.start, end: range.end }), res);
      return;
    }
    if (req.headers.range && total > 0) {
      res.writeHead(416, { ...baseHeaders, 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    res.writeHead(200, { ...baseHeaders, 'Content-Length': String(total) });
    if (headOnly) {
      res.end();
      return;
    }
    this.pipe(fs.createReadStream(filePath), res);
  }

  pipe(stream, res) {
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }

  async proxy(req, res, url, fallbackMime, redirects = 0) {
    const controller = new AbortController();
    const onClose = () => controller.abort();
    res.on('close', onClose);
    const headOnly = req.method === 'HEAD';
    try {
      const headers = { 'Accept-Encoding': 'identity' };
      if (req.headers.range) headers.Range = req.headers.range;
      if (req.headers['user-agent']) headers['User-Agent'] = req.headers['user-agent'];
      const response = await net.fetch(url, {
        method: headOnly ? 'HEAD' : 'GET',
        headers,
        redirect: 'follow',
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400 && response.headers.get('location') && redirects < 5) {
        const next = new URL(response.headers.get('location'), url).toString();
        res.off('close', onClose);
        await this.proxy(req, res, next, fallbackMime, redirects + 1);
        return;
      }
      if (!response.ok && response.status !== 416) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Upstream error');
        return;
      }

      const upstreamType = String(response.headers.get('content-type') || '')
        .split(';')[0]
        .trim();
      const mime = upstreamType.startsWith('audio/') || IMAGE_RE.test(upstreamType)
        ? upstreamType
        : fallbackMime;
      const outHeaders = {
        'Content-Type': mime,
        'Accept-Ranges': 'bytes',
        'Cache-Control': 'no-cache',
        'Access-Control-Allow-Origin': '*',
      };
      const length = response.headers.get('content-length');
      if (length) outHeaders['Content-Length'] = length;
      const contentRange = response.headers.get('content-range');
      if (contentRange) outHeaders['Content-Range'] = contentRange;

      res.writeHead(response.status, outHeaders);
      if (headOnly || response.status === 416 || !response.body) {
        res.end();
        return;
      }
      const stream = Readable.fromWeb(response.body);
      stream.on('error', () => res.destroy());
      await new Promise((resolve) => {
        stream.once('end', resolve);
        stream.once('close', resolve);
        stream.once('error', resolve);
        res.once('finish', resolve);
        res.once('close', resolve);
        stream.pipe(res);
      });
    } catch (error) {
      if (controller.signal.aborted) return;
      console.warn('[cast relay] proxy failed:', error && error.message ? error.message : error);
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
        res.end('Upstream error');
      } else {
        res.destroy();
      }
    } finally {
      res.off('close', onClose);
    }
  }
}

module.exports = {
  CastRelay,
  castTarget,
  dlnaTarget,
  pickLanAddress,
  suffixOf,
  mimeFor,
};
