#!/usr/bin/env node
/**
 * Tiny mock Subsonic/OpenSubsonic server for QA of the Replay Player web UI.
 *
 * - Implements the endpoints app/src/lib/api/subsonic.ts actually calls.
 * - Covers are the real images in design/art/.
 * - stream/download return generated WAV sine tones (24–38 s, a different pitch per song).
 * - Range requests are supported, so seeking an <audio> element works.
 * - CORS matches Navidrome: Access-Control-Allow-Origin: *.
 *
 * Run: node design/mock-subsonic/server.mjs [--port 4599]
 */

import { createServer } from 'node:http';
import { readFileSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const here = dirname(fileURLToPath(import.meta.url));
const artDir = join(here, '..', 'art');
const portArg = process.argv.indexOf('--port');
const PORT = portArg >= 0 ? Number(process.argv[portArg + 1]) : 4599;
const USER = 'demo';

const ART_FILES = ['1011.jpg', '1069.jpg', '1074.jpg', '1080.jpg', '338.jpg', '64.jpg'].filter(
  (name) => existsSync(join(artDir, name)),
);
const artCache = new Map();
function artFor(id) {
  const key = ART_FILES[Math.abs(hash(String(id))) % ART_FILES.length];
  let buffer = artCache.get(key);
  if (!buffer) {
    buffer = readFileSync(join(artDir, key));
    artCache.set(key, buffer);
  }
  return buffer;
}

function hash(value) {
  let h = 0;
  for (let i = 0; i < value.length; i++) h = (h * 31 + value.charCodeAt(i)) | 0;
  return h;
}

/* ------------------------------------------------------------------------- */
/* Library                                                                    */
/* ------------------------------------------------------------------------- */

const artists = [
  { id: 'ar-1', name: 'Helen Sun' },
  { id: 'ar-2', name: 'The Quiet Hours' },
  { id: 'ar-3', name: 'Kite Season' },
];

const albumSeeds = [
  { id: 'al-1', name: 'Night Drive', artistId: 'ar-1', year: 2021, genre: 'Synthwave', created: '2024-02-03T10:00:00Z', playCount: 42 },
  { id: 'al-2', name: 'Low Tide', artistId: 'ar-1', year: 2023, genre: 'Ambient', created: '2024-06-18T09:30:00Z', playCount: 17 },
  { id: 'al-3', name: 'Paper Rooms', artistId: 'ar-2', year: 2020, genre: 'Folk', created: '2024-09-01T08:00:00Z', playCount: 8 },
  { id: 'al-4', name: 'Signal Garden', artistId: 'ar-3', year: 2024, genre: 'Electronic', created: '2025-01-11T12:00:00Z', playCount: 33 },
  { id: 'al-5', name: 'Halftone', artistId: 'ar-1', year: 2019, genre: 'Synthwave', created: '2023-11-20T18:00:00Z', playCount: 61 },
  { id: 'al-6', name: 'Static Bloom', artistId: 'ar-2', year: 2025, genre: 'Dream Pop', created: '2025-11-30T07:15:00Z', playCount: 4 },
];

const songSeeds = [
  ['al-1', 'Midnight Indicator', 27],
  ['al-1', 'Tail Lights', 31],
  ['al-2', 'Salt on the Window', 35],
  ['al-2', 'Low Tide, Slow Light', 28],
  ['al-2', 'Undertow', 24],
  ['al-3', 'Paper Rooms', 33],
  ['al-3', 'The Quiet Hours', 26],
  ['al-4', 'Signal Garden', 30],
  ['al-4', 'Kite Season', 36],
  ['al-4', 'Static Bloom', 25],
  ['al-5', 'Halftone', 29],
  ['al-5', 'Raster', 32],
  ['al-6', 'Late Ferry', 38],
  ['al-6', 'Soft Focus', 27],
];

let songSeq = 0;
const songs = [];
for (const [albumId, title, duration] of songSeeds) {
  songSeq += 1;
  const album = albumSeeds.find((a) => a.id === albumId);
  const artist = artists.find((a) => a.id === album.artistId);
  const id = `s-${songSeq}`;
  songs.push({
    id,
    parent: albumId,
    isDir: false,
    title,
    album: album.name,
    artist: artist.name,
    track: songs.filter((s) => s.albumId === albumId).length + 1,
    year: album.year,
    genre: album.genre,
    coverArt: albumId,
    size: 4_000_000 + songSeq * 33_333,
    contentType: 'audio/wav',
    suffix: 'wav',
    duration,
    bitRate: 705,
    path: `Mock/${artist.name}/${album.name}/${String(songSeq).padStart(2, '0')} ${title}.wav`,
    discNumber: 1,
    created: album.created,
    albumId,
    artistId: artist.id,
    type: 'music',
    starred: id === 's-3' ? '2025-03-01T12:00:00Z' : undefined,
    userRating: id === 's-1' ? 4 : id === 's-8' ? 5 : undefined,
    playCount: album.playCount,
    replayGain: { trackGain: -6.5, albumGain: -5.0 },
  });
}

/* MOCK_WORD_LYRICS=<file.json>: a JSON array of real Replay word-lyrics docs. Song N (in seed order)
   then serves doc N as its word sync and line lyrics, and lasts as long as that doc (poster tests). */
const realLyrics = process.env.MOCK_WORD_LYRICS ? JSON.parse(readFileSync(process.env.MOCK_WORD_LYRICS, 'utf8')) : [];
const realLyricsBySong = new Map();
realLyrics.slice(0, songs.length).forEach((doc, i) => {
  const song = songs[i];
  const last = doc.lines[doc.lines.length - 1];
  song.duration = Math.ceil((last?.end ?? last?.start ?? 0) / 1000) + 5;
  song.title = `${doc.title}`.slice(0, 40);
  realLyricsBySong.set(song.id, doc);
});

const albums = albumSeeds.map((seed) => {
  const artist = artists.find((a) => a.id === seed.artistId);
  const albumSongs = songs.filter((s) => s.albumId === seed.id);
  return {
    id: seed.id,
    name: seed.name,
    artist: artist.name,
    artistId: artist.id,
    coverArt: seed.id,
    songCount: albumSongs.length,
    duration: albumSongs.reduce((sum, s) => sum + s.duration, 0),
    playCount: seed.playCount,
    created: seed.created,
    starred: seed.id === 'al-2' ? '2025-02-14T09:00:00Z' : undefined,
    year: seed.year,
    genre: seed.genre,
    playDate: seed.created,
  };
});

const playlists = [
  {
    id: 'pl-1',
    name: 'Late Night',
    comment: 'Slow ones after midnight.',
    owner: USER,
    public: true,
    created: '2025-01-02T22:00:00Z',
    changed: '2025-03-04T23:10:00Z',
    entries: ['s-1', 's-6', 's-9'],
  },
  {
    id: 'pl-2',
    name: 'Focus',
    comment: 'No lyrics, no vocals, no excuses.',
    owner: USER,
    public: false,
    created: '2024-12-12T09:00:00Z',
    changed: '2025-02-27T10:40:00Z',
    entries: ['s-2', 's-3', 's-10', 's-12'],
  },
  {
    id: 'pl-3',
    name: 'Empty Shelf',
    comment: 'For whatever comes next.',
    owner: USER,
    public: false,
    created: '2025-03-09T14:00:00Z',
    changed: '2025-03-09T14:00:00Z',
    entries: [],
  },
];

let playlistSeq = playlists.length;

/* ------------------------------------------------------------------------- */
/* Replay event sink (POST /api/events)                                       */
/* ------------------------------------------------------------------------- */

const REPLAY_TOKEN = 'test-token';
const replayEvents = [];
const replayIds = new Set();

/* ------------------------------------------------------------------------- */
/* Replay sessions (handoff / remote control)                                 */
/* ------------------------------------------------------------------------- */

const MOCK_DEVICE = { id: 'mock-self', name: 'QA Browser', kind: 'browser' };
const mockSessions = new Map();
const mockCommands = new Map();
const mockWaiters = new Map();
/** Word-sync requests made from the song menu (GET/POST /api/lyrics/requests). */
const wordSyncRequests = new Map();
const COMMAND_TTL_MS = 60_000;
const COMMAND_LIMIT = 20;

function mockTakeCommands(deviceId) {
  const now = Date.now();
  const list = (mockCommands.get(deviceId) || []).filter(
    (command) => Date.parse(command.expiresAt || '') > now,
  );
  mockCommands.delete(deviceId);
  return list;
}

function mockFlushWaiter(deviceId) {
  const waiter = mockWaiters.get(deviceId);
  if (!waiter) return;
  const commands = mockTakeCommands(deviceId);
  if (!commands.length) return;
  mockWaiters.delete(deviceId);
  clearTimeout(waiter.timer);
  json(waiter.res, { commands });
}

function mockSessionSummary(session, now = Date.now()) {
  const age = now - Date.parse(session.updatedAt || '');
  let position = Number(session.positionMs) || 0;
  if (session.playing) position += Math.max(0, now - (session.positionAt || now));
  const duration = session.current && Number(session.current.durationMs);
  if (duration > 0) position = Math.min(position, duration);
  return {
    ...session,
    positionMs: Math.max(0, Math.round(position)),
    positionAt: now,
    stale: !Number.isFinite(age) || age > 2 * 60_000,
  };
}

function mockStoreSession(raw, fallbackId) {
  const body = raw && typeof raw === 'object' ? raw : {};
  const deviceId = String(body.deviceId || fallbackId || `mock-${Date.now()}`).slice(0, 200);
  const now = Date.now();
  const queue = Array.isArray(body.queue) ? body.queue.slice(0, 1000) : [];
  const index = Number.isFinite(Number(body.index)) ? Math.round(Number(body.index)) : (queue.length ? 0 : -1);
  const session = {
    deviceId,
    deviceName: String(body.deviceName || body.name || deviceId).slice(0, 200),
    kind: String(body.kind || 'other').slice(0, 40),
    updatedAt: new Date(now).toISOString(),
    playing: Boolean(body.playing),
    current: body.current && typeof body.current === 'object'
      ? body.current
      : (index >= 0 ? queue[index] || null : null),
    positionMs: Math.max(0, Math.round(Number(body.positionMs) || 0)),
    positionAt: now,
    queue,
    index: queue.length ? Math.max(0, Math.min(queue.length - 1, index)) : -1,
    shuffle: Boolean(body.shuffle),
    repeat: ['off', 'all', 'one'].includes(String(body.repeat)) ? String(body.repeat) : 'off',
    speed: Math.min(2, Math.max(0.5, Number(body.speed) || 1)),
    context: body.context && typeof body.context === 'object' ? body.context : null,
  };
  mockSessions.set(deviceId, session);
  return session;
}

function readJsonAsync(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 5_000_000) {
        req.destroy();
        reject(new Error('body too large'));
      }
    });
    req.on('end', () => {
      try {
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error('invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}


/* ------------------------------------------------------------------------- */
/* Audio                                                                      */
/* ------------------------------------------------------------------------- */

const wavCache = new Map();
function wavFor(song) {
  let buffer = wavCache.get(song.id);
  if (buffer) return buffer;
  const sampleRate = 22050;
  const seconds = song.duration;
  const total = Math.floor(sampleRate * seconds);
  const data = Buffer.alloc(44 + total * 2);
  data.write('RIFF', 0);
  data.writeUInt32LE(36 + total * 2, 4);
  data.write('WAVE', 8);
  data.write('fmt ', 12);
  data.writeUInt32LE(16, 16);
  data.writeUInt16LE(1, 20);
  data.writeUInt16LE(1, 22);
  data.writeUInt32LE(sampleRate, 24);
  data.writeUInt32LE(sampleRate * 2, 28);
  data.writeUInt16LE(2, 32);
  data.writeUInt16LE(16, 34);
  data.write('data', 36);
  data.writeUInt32LE(total * 2, 40);

  const index = Number(song.id.replace('s-', '')) || 1;
  const freq = 160 * Math.pow(2, ((index - 1) % 12) / 12);
  const fade = Math.round(sampleRate * 0.6);
  for (let i = 0; i < total; i++) {
    const t = i / sampleRate;
    const env = Math.min(1, i / fade, (total - i) / fade);
    const wobble = 1 + 0.15 * Math.sin(2 * Math.PI * 0.35 * t);
    const sample =
      0.26 * Math.sin(2 * Math.PI * freq * t) +
      0.12 * Math.sin(2 * Math.PI * freq * 2 * t) +
      0.05 * Math.sin(2 * Math.PI * freq * 3 * t) +
      0.02 * Math.sin(2 * Math.PI * freq * 0.5 * t);
    const value = Math.max(-1, Math.min(1, sample * env * wobble * 0.85));
    data.writeInt16LE(Math.round(value * 32767), 44 + i * 2);
  }
  buffer = data;
  wavCache.set(song.id, buffer);
  return buffer;
}

/* ------------------------------------------------------------------------- */
/* Helpers                                                                    */
/* ------------------------------------------------------------------------- */

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, HEAD, POST, PUT, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Range, Content-Type, Accept, Origin, Authorization',
  'Access-Control-Expose-Headers': 'Content-Range, Accept-Ranges, Content-Length',
};

function json(res, body, status = 200) {
  const text = JSON.stringify(body);
  res.writeHead(status, {
    ...CORS,
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(text),
  });
  res.end(text);
}

function ok(res, payload = {}) {
  json(res, { 'subsonic-response': { status: 'ok', version: '1.16.1', ...payload } });
}

function fail(res, code, message) {
  json(res, {
    'subsonic-response': {
      status: 'failed',
      version: '1.16.1',
      error: { code, message },
    },
  });
}

function withCover(song) {
  return { ...song };
}

function albumJson(album, { includeSongs = false } = {}) {
  const payload = {
    id: album.id,
    name: album.name,
    artist: album.artist,
    artistId: album.artistId,
    coverArt: album.coverArt,
    songCount: album.songCount,
    duration: album.duration,
    playCount: album.playCount,
    created: album.created,
    starred: album.starred,
    year: album.year,
    genre: album.genre,
    playDate: album.playDate,
  };
  if (includeSongs) payload.song = songs.filter((s) => s.albumId === album.id).map(withCover);
  return payload;
}

function artistJson(artist, { includeAlbums = false } = {}) {
  const payload = {
    id: artist.id,
    name: artist.name,
    albumCount: albumSeeds.filter((a) => a.artistId === artist.id).length,
    coverArt: `artist-${artist.id}`,
    starred: artist.id === 'ar-3' ? '2025-01-01T00:00:00Z' : undefined,
  };
  if (includeAlbums) {
    payload.album = albums
      .filter((a) => a.artistId === artist.id)
      .map((album) => albumJson(album, { includeSongs: true }));
  }
  return payload;
}

function playlistJson(playlist, { includeEntries = false } = {}) {
  const entries = playlist.entries
    .map((id) => songs.find((s) => s.id === id))
    .filter(Boolean)
    .map(withCover);
  const payload = {
    id: playlist.id,
    name: playlist.name,
    comment: playlist.comment,
    owner: playlist.owner,
    public: playlist.public,
    songCount: entries.length,
    duration: entries.reduce((sum, s) => sum + s.duration, 0),
    created: playlist.created,
    changed: playlist.changed,
    coverArt: playlist.id,
  };
  if (includeEntries) payload.entry = entries;
  return payload;
}

function paginate(list, params) {
  const offset = Number(params.get('offset') || 0) || 0;
  const size = Number(params.get('size') || list.length) || list.length;
  return list.slice(offset, offset + Math.max(0, size));
}

function sendBinary(req, res, buffer, contentType) {
  const range = req.headers.range;
  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range.trim());
    if (match) {
      const start = match[1] === '' ? Math.max(0, buffer.length - Number(match[2])) : Number(match[1]);
      const end = match[1] === '' || match[2] === '' ? buffer.length - 1 : Number(match[2]);
      if (start >= 0 && start <= end && start < buffer.length) {
        const last = Math.min(end, buffer.length - 1);
        const chunk = buffer.subarray(start, last + 1);
        res.writeHead(206, {
          ...CORS,
          'Content-Type': contentType,
          'Content-Length': chunk.length,
          'Content-Range': `bytes ${start}-${last}/${buffer.length}`,
          'Accept-Ranges': 'bytes',
          'Cache-Control': 'no-store',
        });
        res.end(chunk);
        return;
      }
    }
  }
  res.writeHead(200, {
    ...CORS,
    'Content-Type': contentType,
    'Content-Length': buffer.length,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'no-store',
  });
  res.end(buffer);
}

function lyricsFor(id) {
  const song = songs.find((s) => s.id === id);
  if (!song) return [];
  const real = realLyricsBySong.get(id);
  if (real) {
    return [{ displayArtist: song.artist, displayTitle: song.title, lang: 'en', synced: true, offset: 0,
      line: real.lines.map((line) => ({ start: line.start, value: line.text })) }];
  }
  const lines = [
    `The ${song.album.toLowerCase()} keeps its own time`,
    'A window left open, a light left behind',
    'Every small noise is a measure of room',
    'Hold the low note until the walls agree',
    'Then let the quiet do the rest',
  ];
  return [
    {
      displayArtist: song.artist,
      displayTitle: song.title,
      lang: 'en',
      synced: true,
      offset: 0,
      line: lines.map((value, index) => ({ start: index * 4000, value })),
    },
  ];
}

/* ------------------------------------------------------------------------- */
/* Router                                                                     */
/* ------------------------------------------------------------------------- */

const server = createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    res.end();
    return;
  }

  const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
  const params = url.searchParams;

  if (url.pathname === '/healthz') {
    json(res, { ok: true });
    return;
  }

  /* ---- Replay sessions (bearer test-token) + test-only injection ---- */

  if (url.pathname === '/__mock/sessions') {
    if (req.method === 'GET') {
      json(res, {
        sessions: [...mockSessions.values()].map((session) => mockSessionSummary(session)),
      });
      return;
    }
    if (req.method !== 'POST') {
      json(res, { error: 'method not allowed' }, 405);
      return;
    }
    try {
      const body = await readJsonAsync(req);
      const session = mockStoreSession(body.session || body, body.deviceId || 'fake-device');
      json(res, { ok: true, session: mockSessionSummary(session) }, 201);
    } catch (error) {
      json(res, { error: error instanceof Error ? error.message : 'bad request' }, 400);
    }
    return;
  }

  if (url.pathname.startsWith('/api/lyrics/')) {
    // Replay word-sync lyrics: every mock song gets the same lines with evenly spread word times.
    if ((req.headers.authorization || '') !== `Bearer ${REPLAY_TOKEN}`) {
      json(res, { error: 'unauthorized' }, 401);
      return;
    }

    if (url.pathname === '/api/lyrics/requests') {
      if (req.method === 'POST') {
        let body;
        try {
          body = await readJsonAsync(req);
        } catch (error) {
          json(res, { error: error instanceof Error ? error.message : 'bad request' }, 400);
          return;
        }
        const songId = String(body.songId ?? '').trim();
        if (!/^[A-Za-z0-9_-]{1,64}$/.test(songId)) {
          json(res, { error: 'bad song id' }, 400);
          return;
        }
        // Like the real site: songs that already have word lyrics (all but "Raster") are done.
        if (songs.find((song) => song.id === songId)?.title !== 'Raster') {
          json(res, { status: 'done' });
          return;
        }
        const existing = wordSyncRequests.get(songId);
        if (existing && (existing.status === 'queued' || existing.status === 'processing')) {
          json(res, existing);
          return;
        }
        if (existing && existing.status === 'done') {
          json(res, { status: 'done' });
          return;
        }
        const now = new Date().toISOString();
        const request = {
          songId,
          title: String(body.title ?? '').slice(0, 200),
          artist: String(body.artist ?? '').slice(0, 200),
          album: String(body.album ?? '').slice(0, 200),
          status: 'queued',
          stage: null,
          error: null,
          requestedAt: now,
          updatedAt: now,
          requestedBy: MOCK_DEVICE.name,
        };
        wordSyncRequests.set(songId, request);
        // queued → processing → done, so the QA can watch the card move.
        setTimeout(() => {
          const current = wordSyncRequests.get(songId);
          if (!current || current.status !== 'queued') return;
          wordSyncRequests.set(songId, {
            ...current,
            status: 'processing',
            stage: 'aligning lyrics',
            updatedAt: new Date().toISOString(),
          });
        }, 1200);
        setTimeout(() => {
          const current = wordSyncRequests.get(songId);
          if (!current || current.status !== 'processing') return;
          wordSyncRequests.set(songId, {
            ...current,
            status: 'done',
            stage: null,
            error: null,
            updatedAt: new Date().toISOString(),
          });
        }, 3000);
        json(res, request);
        return;
      }
      if (req.method !== 'GET') {
        json(res, { error: 'method not allowed' }, 405);
        return;
      }
      const requests = [...wordSyncRequests.values()]
        .sort((a, b) => String(b.requestedAt).localeCompare(String(a.requestedAt)))
        .slice(0, 100);
      json(res, { requests });
      return;
    }

    const id = decodeURIComponent(url.pathname.slice('/api/lyrics/'.length));
    // "Raster" has no word sync until it has been requested (the song-menu request check uses it).
    if (songs.find((song) => song.id === id)?.title === 'Raster' && wordSyncRequests.get(id)?.status !== 'done') {
      json(res, { error: 'no word lyrics for this song' }, 404);
      return;
    }
    if (realLyricsBySong.has(id)) {
      json(res, realLyricsBySong.get(id));
      return;
    }
    const [first] = lyricsFor(id);
    const lines = (first?.line ?? []).map((line) => {
      const words = line.value.split(/\s+/).filter(Boolean);
      const step = 3200 / Math.max(1, words.length);
      return {
        start: line.start,
        end: line.start + 4000,
        text: line.value,
        words: words.map((text, i) => ({ text, start: Math.round(line.start + i * step), end: Math.round(line.start + (i + 1) * step) })),
      };
    });
    json(res, { v: 1, songId: id, source: 'mock', lines });
    return;
  }

  if (url.pathname.startsWith('/api/sessions')) {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${REPLAY_TOKEN}`) {
      json(res, { error: 'unauthorized' }, 401);
      return;
    }
    const now = Date.now();

    if (url.pathname === '/api/sessions' && req.method === 'GET') {
      const sessions = [...mockSessions.values()]
        .filter((session) => session.deviceId !== MOCK_DEVICE.id)
        .filter((session) => now - Date.parse(session.updatedAt || '') <= 12 * 60 * 60_000)
        .sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)))
        .map((session) => mockSessionSummary(session, now));
      json(res, { sessions });
      return;
    }

    if (url.pathname === '/api/sessions/me' && req.method === 'PUT') {
      try {
        const body = await readJsonAsync(req);
        const session = mockStoreSession(body, MOCK_DEVICE.id);
        json(res, { ok: true, session: mockSessionSummary(session) });
      } catch (error) {
        json(res, { error: error instanceof Error ? error.message : 'bad request' }, 400);
      }
      return;
    }

    if (url.pathname === '/api/sessions/me' && req.method === 'DELETE') {
      mockSessions.delete(MOCK_DEVICE.id);
      mockCommands.delete(MOCK_DEVICE.id);
      const waiter = mockWaiters.get(MOCK_DEVICE.id);
      if (waiter) {
        mockWaiters.delete(MOCK_DEVICE.id);
        clearTimeout(waiter.timer);
        json(waiter.res, { commands: [] });
      }
      json(res, { ok: true });
      return;
    }

    if (url.pathname === '/api/sessions/me/commands' && req.method === 'GET') {
      const pending = mockTakeCommands(MOCK_DEVICE.id);
      if (pending.length) {
        json(res, { commands: pending });
        return;
      }
      // Hold the long-poll at most 2 s here: the real server holds 25 s, but in the browser QA the
      // held request eats one of Chrome's 6 connections to this host and starves downloads.
      const wait = Math.min(2, Math.max(0, Math.floor(Number(params.get('wait')) || 0)));
      if (wait <= 0 || mockWaiters.has(MOCK_DEVICE.id)) {
        json(res, { commands: [] });
        return;
      }
      const waiter = { res, timer: null };
      waiter.timer = setTimeout(() => {
        const current = mockWaiters.get(MOCK_DEVICE.id);
        if (current !== waiter) return;
        mockWaiters.delete(MOCK_DEVICE.id);
        json(res, { commands: mockTakeCommands(MOCK_DEVICE.id) });
      }, wait * 1000);
      mockWaiters.set(MOCK_DEVICE.id, waiter);
      res.on('close', () => {
        const current = mockWaiters.get(MOCK_DEVICE.id);
        if (current !== waiter) return;
        mockWaiters.delete(MOCK_DEVICE.id);
        clearTimeout(waiter.timer);
      });
      return;
    }

    const commandMatch = /^\/api\/sessions\/([A-Za-z0-9_-]+)\/commands$/.exec(url.pathname);
    if (commandMatch && req.method === 'POST') {
      const targetId = commandMatch[1] === 'me' ? MOCK_DEVICE.id : commandMatch[1];
      if (!mockSessions.has(targetId)) {
        json(res, { error: 'unknown session' }, 404);
        return;
      }
      try {
        const body = await readJsonAsync(req);
        const type = String(body.type || '').toLowerCase();
        if (!['play', 'pause', 'toggle', 'next', 'previous', 'seek', 'takeover'].includes(type)) {
          json(res, { error: 'invalid command' }, 400);
          return;
        }
        const command = {
          id: `cmd-${now}-${Math.random().toString(36).slice(2, 8)}`,
          type,
          createdAt: new Date(now).toISOString(),
          expiresAt: new Date(now + COMMAND_TTL_MS).toISOString(),
          byDeviceId: MOCK_DEVICE.id,
          byDeviceName: MOCK_DEVICE.name,
        };
        if (type === 'seek') command.positionMs = Math.max(0, Math.round(Number(body.positionMs) || 0));
        const list = mockCommands.get(targetId) || [];
        list.push(command);
        while (list.length > COMMAND_LIMIT) list.shift();
        mockCommands.set(targetId, list);
        mockFlushWaiter(targetId);
        json(res, { ok: true, command });
      } catch (error) {
        json(res, { error: error instanceof Error ? error.message : 'bad request' }, 400);
      }
      return;
    }

    json(res, { error: 'not found' }, 404);
    return;
  }

  if (url.pathname === '/api/events') {
    const auth = req.headers.authorization || '';
    if (auth !== `Bearer ${REPLAY_TOKEN}`) {
      json(res, { error: 'unauthorized' }, 401);
      return;
    }
    if (req.method === 'GET') {
      json(res, { count: replayEvents.length, events: replayEvents });
      return;
    }
    if (req.method !== 'POST') {
      json(res, { error: 'method not allowed' }, 405);
      return;
    }
    let raw = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 5_000_000) req.destroy();
    });
    req.on('end', () => {
      try {
        const body = JSON.parse(raw || '{}');
        const list = Array.isArray(body.events) ? body.events : [];
        let accepted = 0;
        let duplicates = 0;
        const rejected = [];
        for (const event of list) {
          const id = event && typeof event.id === 'string' ? event.id : '';
          const title =
            event && event.track && typeof event.track.title === 'string'
              ? event.track.title
              : '';
          if (!id || !event.start || !title) {
            rejected.push({ id, error: 'missing id, start or track.title' });
            continue;
          }
          if (replayIds.has(id)) {
            duplicates += 1;
            continue;
          }
          replayIds.add(id);
          replayEvents.push(event);
          accepted += 1;
        }
        json(res, { accepted, duplicates, rejected });
      } catch {
        json(res, { error: 'invalid JSON' }, 400);
      }
    });
    return;
  }

  if (url.pathname === '/' || url.pathname === '/health') {
    json(res, { ok: true, songs: songs.length, albums: albums.length, playlists: playlists.length });
    return;
  }

  const method = url.pathname.replace(/^\/rest\//, '').replace(/\.view$/, '');
  if (!url.pathname.startsWith('/rest/')) {
    fail(res, 0, `Unknown route ${url.pathname}`);
    return;
  }

  try {
    switch (method) {
      case 'ping':
        return ok(res);

      case 'getArtists': {
        const sorted = [...artists].sort((a, b) => a.name.localeCompare(b.name));
        const index = [
          { name: sorted[0]?.name?.[0]?.toUpperCase() || '#', artist: sorted.map((a) => artistJson(a)) },
        ];
        return ok(res, { artists: { ignoredArticles: 'The El La Los Las Le Les', index } });
      }

      case 'getArtist': {
        const artist = artists.find((a) => a.id === params.get('id'));
        if (!artist) return fail(res, 70, 'Artist not found');
        return ok(res, { artist: artistJson(artist, { includeAlbums: true }) });
      }

      case 'getAlbum': {
        const album = albums.find((a) => a.id === params.get('id'));
        if (!album) return fail(res, 70, 'Album not found');
        return ok(res, { album: albumJson(album, { includeSongs: true }) });
      }

      case 'getAlbumList2': {
        const type = params.get('type') || 'random';
        let list = [...albums];
        switch (type) {
          case 'newest':
          case 'recent':
            list.sort((a, b) => (a.created < b.created ? 1 : -1));
            break;
          case 'frequent':
            list.sort((a, b) => b.playCount - a.playCount);
            break;
          case 'starred':
            list = list.filter((a) => a.starred);
            break;
          case 'alphabeticalByName':
            list.sort((a, b) => a.name.localeCompare(b.name));
            break;
          case 'alphabeticalByArtist':
            list.sort((a, b) => a.artist.localeCompare(b.artist) || a.name.localeCompare(b.name));
            break;
          case 'byYear':
            list.sort((a, b) => b.year - a.year || a.name.localeCompare(b.name));
            break;
          case 'byGenre':
            list.sort((a, b) => a.genre.localeCompare(b.genre) || a.name.localeCompare(b.name));
            break;
          case 'random':
          default:
            list.sort(() => Math.random() - 0.5);
            break;
        }
        return ok(res, { albumList2: { album: paginate(list, params).map((a) => albumJson(a)) } });
      }

      case 'getRandomSongs': {
        const size = Number(params.get('size') || 50) || 50;
        const list = [...songs].sort(() => Math.random() - 0.5).slice(0, size);
        return ok(res, { randomSongs: { song: list.map(withCover) } });
      }

      case 'search3': {
        const query = (params.get('query') || '').trim().toLowerCase();
        const match = (value) => !query || String(value).toLowerCase().includes(query);
        const foundArtists = artists.filter((a) => match(a.name));
        const foundAlbums = albums.filter((a) => match(a.name) || match(a.artist) || match(a.genre));
        const foundSongs = songs.filter(
          (s) => match(s.title) || match(s.album) || match(s.artist) || match(s.genre),
        );
        const artistOffset = Number(params.get('artistOffset') || 0) || 0;
        const albumOffset = Number(params.get('albumOffset') || 0) || 0;
        const songOffset = Number(params.get('songOffset') || 0) || 0;
        const artistCount = Number(params.get('artistCount') ?? 20);
        const albumCount = Number(params.get('albumCount') ?? 20);
        const songCount = Number(params.get('songCount') ?? 20);
        return ok(res, {
          searchResult3: {
            artist: foundArtists.slice(artistOffset, artistOffset + artistCount).map((a) => artistJson(a)),
            album: foundAlbums.slice(albumOffset, albumOffset + albumCount).map((a) => albumJson(a)),
            song: foundSongs.slice(songOffset, songOffset + songCount).map(withCover),
          },
        });
      }

      case 'getTopSongs': {
        const name = (params.get('artist') || '').trim().toLowerCase();
        const count = Math.max(0, Number(params.get('count') || 10) || 10);
        const list = songs
          .filter((s) => s.artist.toLowerCase() === name)
          .sort((a, b) => (b.playCount || 0) - (a.playCount || 0) || a.title.localeCompare(b.title))
          .slice(0, count);
        return ok(res, { topSongs: { song: list.map(withCover) } });
      }

      case 'getPlaylists':
        return ok(res, { playlists: { playlist: playlists.map((p) => playlistJson(p)) } });

      case 'getPlaylist': {
        const playlist = playlists.find((p) => p.id === params.get('id'));
        if (!playlist) return fail(res, 70, 'Playlist not found');
        return ok(res, { playlist: playlistJson(playlist, { includeEntries: true }) });
      }

      case 'createPlaylist': {
        const name = (params.get('name') || '').trim() || `Playlist ${playlistSeq + 1}`;
        playlistSeq += 1;
        const now = new Date().toISOString();
        const playlist = {
          id: `pl-${playlistSeq}`,
          name,
          comment: '',
          owner: USER,
          public: false,
          created: now,
          changed: now,
          entries: params.getAll('songId').filter((id) => songs.some((s) => s.id === id)),
        };
        playlists.push(playlist);
        return ok(res);
      }

      case 'updatePlaylist': {
        const playlist = playlists.find((p) => p.id === params.get('playlistId'));
        if (!playlist) return fail(res, 70, 'Playlist not found');
        if (params.has('name')) playlist.name = params.get('name') || playlist.name;
        if (params.has('comment')) playlist.comment = params.get('comment') || '';
        if (params.has('public')) playlist.public = params.get('public') === 'true';
        const remove = params
          .getAll('songIndexToRemove')
          .map((value) => Number(value))
          .filter((value) => Number.isInteger(value) && value >= 0)
          .sort((a, b) => b - a);
        for (const index of remove) playlist.entries.splice(index, 1);
        const add = params.getAll('songIdToAdd').filter((id) => songs.some((s) => s.id === id));
        playlist.entries.push(...add);
        playlist.changed = new Date().toISOString();
        return ok(res);
      }

      case 'deletePlaylist': {
        const at = playlists.findIndex((p) => p.id === params.get('id'));
        if (at < 0) return fail(res, 70, 'Playlist not found');
        playlists.splice(at, 1);
        return ok(res);
      }

      case 'star':
      case 'unstar': {
        const starred = method === 'star';
        const value = starred ? new Date().toISOString() : undefined;
        const song = songs.find((s) => s.id === params.get('id'));
        if (song) song.starred = value;
        const album = albums.find((a) => a.id === params.get('albumId'));
        if (album) album.starred = value;
        const artist = artists.find((a) => a.id === params.get('artistId'));
        if (artist) artist.starred = value;
        return ok(res);
      }

      case 'setRating': {
        const song = songs.find((s) => s.id === params.get('id'));
        if (song) song.userRating = Number(params.get('rating') || 0);
        return ok(res);
      }

      case 'getStarred2':
        return ok(res, {
          starred2: {
            artist: artists.filter((a) => a.starred).map((a) => artistJson(a)),
            album: albums.filter((a) => a.starred).map((a) => albumJson(a)),
            song: songs.filter((s) => s.starred).map(withCover),
          },
        });

      case 'getLyricsBySongId': {
        const id = params.get('id') || '';
        return ok(res, { lyricsList: { structuredLyrics: lyricsFor(id) } });
      }

      case 'getCoverArt': {
        const id = params.get('id') || url.pathname;
        return sendBinary(req, res, artFor(id), 'image/jpeg');
      }

      case 'stream':
      case 'download': {
        const song = songs.find((s) => s.id === params.get('id'));
        if (!song) return fail(res, 70, 'Song not found');
        return sendBinary(req, res, wavFor(song), 'audio/wav');
      }

      case 'scrobble':
        return ok(res);

      default:
        return fail(res, 0, `Mock server does not implement ${method}`);
    }
  } catch (error) {
    console.error(error);
    fail(res, 0, error instanceof Error ? error.message : 'Mock server error');
  }
});

server.listen(PORT, () => {
  console.log(`Mock Subsonic on http://127.0.0.1:${PORT} · ${songs.length} songs, ${albums.length} albums, ${playlists.length} playlists`);
  console.log(`Log in with server http://127.0.0.1:${PORT}, user ${USER}, any password.`);
});
