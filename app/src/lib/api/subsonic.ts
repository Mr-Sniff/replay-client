/**
 * Subsonic / OpenSubsonic API client.
 *
 * Every request is a plain GET:
 *   {server}/rest/<method>?u&t&s&v=1.16.1&c=replay-player&f=json
 * with t = md5(password + salt). The password itself is never stored.
 */

import SparkMD5 from 'spark-md5';
import type { TrackItem } from '../native/player';
import { cacheKey, cached, dropCachePrefix, peekCache, writeCache } from './cache';

export const CLIENT_NAME = 'replay-player';
export const API_VERSION = '1.16.1';

/* ---------- API types (only the fields we use) ---------- */

export interface ReplayGain {
  trackGain?: number;
  albumGain?: number;
  trackPeak?: number;
  albumPeak?: number;
  baseGain?: number;
  fallbackGain?: number;
}

export interface Song {
  id: string;
  parent?: string;
  isDir?: boolean;
  title: string;
  album?: string;
  artist?: string;
  track?: number;
  year?: number;
  genre?: string;
  coverArt?: string;
  size?: number;
  contentType?: string;
  suffix?: string;
  duration?: number;
  bitRate?: number;
  /** OpenSubsonic audio details. */
  samplingRate?: number;
  bitDepth?: number;
  path?: string;
  discNumber?: number;
  created?: string;
  albumId?: string;
  artistId?: string;
  /** OpenSubsonic: every credited artist (collaborations list more than one). */
  artists?: { id?: string; name: string }[];
  displayArtist?: string;
  type?: string;
  starred?: string;
  userRating?: number;
  playCount?: number;
  replayGain?: ReplayGain;
}

export interface Album {
  id: string;
  name: string;
  artist?: string;
  artistId?: string;
  coverArt?: string;
  songCount?: number;
  duration?: number;
  playCount?: number;
  created?: string;
  starred?: string;
  year?: number;
  genre?: string;
  song?: Song[];
}

export interface Artist {
  id: string;
  name: string;
  albumCount?: number;
  coverArt?: string;
  artistImageUrl?: string;
  starred?: string;
  album?: Album[];
}

export interface Playlist {
  id: string;
  name: string;
  comment?: string;
  owner?: string;
  public?: boolean;
  songCount?: number;
  duration?: number;
  created?: string;
  changed?: string;
  coverArt?: string;
  entry?: Song[];
}

export interface LyricsWord {
  text: string;
  start: number;
  end?: number;
}

export interface LyricsLine {
  start?: number;
  value: string;
  /** Word timings (ms) from Replay's word-sync tool; absent for Navidrome lyrics. */
  words?: LyricsWord[];
}

export interface StructuredLyrics {
  displayArtist?: string;
  displayTitle?: string;
  lang?: string;
  synced: boolean;
  /** True when every line carries word timings (Replay word-sync). */
  wordSynced?: boolean;
  line: LyricsLine[];
  offset?: number;
}

export interface SearchResult {
  artist?: Artist[];
  album?: Album[];
  song?: Song[];
}

export type AlbumListType =
  | 'random'
  | 'newest'
  | 'frequent'
  | 'recent'
  | 'starred'
  | 'alphabeticalByName'
  | 'alphabeticalByArtist'
  | 'byYear'
  | 'byGenre';

export interface AlbumListOptions {
  size?: number;
  offset?: number;
  fromYear?: number;
  toYear?: number;
  genre?: string;
}

export interface SearchOptions {
  artistCount?: number;
  albumCount?: number;
  songCount?: number;
  artistOffset?: number;
  albumOffset?: number;
  songOffset?: number;
}

export type TranscodeFormat = 'original' | 'opus-128' | 'opus-96' | 'mp3-192' | 'mp3-128';

export const TRANSCODE_OPTIONS: { value: TranscodeFormat; label: string }[] = [
  { value: 'original', label: 'Original file' },
  { value: 'opus-128', label: 'Opus · 128 kbps' },
  { value: 'opus-96', label: 'Opus · 96 kbps' },
  { value: 'mp3-192', label: 'MP3 · 192 kbps' },
  { value: 'mp3-128', label: 'MP3 · 128 kbps' },
];

export function transcodeParams(choice: TranscodeFormat): { format?: string; maxBitRate?: number } {
  switch (choice) {
    case 'opus-128':
      return { format: 'opus', maxBitRate: 128 };
    case 'opus-96':
      return { format: 'opus', maxBitRate: 96 };
    case 'mp3-192':
      return { format: 'mp3', maxBitRate: 192 };
    case 'mp3-128':
      return { format: 'mp3', maxBitRate: 128 };
    case 'original':
    default:
      return {};
  }
}

/* ---------- auth ---------- */

export interface Credentials {
  server: string;
  user: string;
  token: string;
  salt: string;
}

export function normalizeServer(input: string): string {
  let server = input.trim();
  if (!server) return '';
  if (!/^https?:\/\//i.test(server)) server = `https://${server}`;
  return server.replace(/\/+$/, '');
}

export function randomSalt(length = 12): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const bytes = new Uint8Array(length);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) crypto.getRandomValues(bytes);
  else for (let i = 0; i < length; i++) bytes[i] = Math.floor(Math.random() * 256);
  let out = '';
  for (let i = 0; i < length; i++) out += alphabet[bytes[i] % alphabet.length];
  return out;
}

/** md5(password + salt), the Subsonic token scheme. */
export function makeToken(password: string, salt: string): string {
  return SparkMD5.hash(password + salt);
}

export function credentialsFor(server: string, user: string, password: string): Credentials {
  const salt = randomSalt();
  return {
    server: normalizeServer(server),
    user: user.trim(),
    salt,
    token: makeToken(password, salt),
  };
}

/* ---------- errors ---------- */

const ERROR_TEXT: Record<number, string> = {
  0: 'Something went wrong on the server.',
  10: 'The server is missing a required parameter.',
  20: 'This client is not supported by the server.',
  30: 'The server does not support this feature.',
  40: 'Wrong username or password.',
  41: 'Token authentication is not enabled on the server.',
  50: 'This account is not allowed to do that.',
  60: 'The server tried to use a paid feature.',
  70: 'Not found on the server.',
};

export class SubsonicError extends Error {
  code: number | undefined;

  constructor(message: string, code?: number) {
    super(message);
    this.name = 'SubsonicError';
    this.code = code;
  }
}

/** A friendly sentence for the UI. */
export function friendlyError(err: unknown): string {
  if (err instanceof SubsonicError) return err.message;
  if (err instanceof TypeError) {
    return "Can't reach the server. Check the address and your connection.";
  }
  if (err instanceof Error) {
    if (/abort/i.test(err.message)) return 'The request was cancelled.';
    return err.message;
  }
  return 'Something went wrong.';
}

/* ---------- response typing ---------- */

type ParamValue = string | number | boolean | undefined | (string | number)[];
type Params = Record<string, ParamValue>;

interface Envelope {
  'subsonic-response'?: {
    status?: string;
    version?: string;
    error?: { code?: number; message?: string };
    [key: string]: unknown;
  };
}

/* ---------- client ---------- */

export class Subsonic {
  readonly creds: Credentials;

  constructor(creds: Credentials) {
    this.creds = creds;
  }

  /** Mutation happened: drop this account's cached browse responses. */
  private invalidate(): void {
    dropCachePrefix(cacheKey(this.creds.user, this.creds.server, ''));
  }

  /** Last cached response for a client key, for instant paint before a refresh. */
  peek<T>(name: string): T | null {
    return peekCache<T>(cacheKey(this.creds.user, this.creds.server, name));
  }

  /** Store a small app-level entry under this account's prefix (e.g. playlist summaries). */
  remember<T>(name: string, data: T): void {
    writeCache(cacheKey(this.creds.user, this.creds.server, name), data);
  }

  /* ----- URLs ----- */

  authQuery(): string {
    const { user, token, salt } = this.creds;
    return `u=${encodeURIComponent(user)}&t=${encodeURIComponent(token)}&s=${encodeURIComponent(
      salt,
    )}&v=${API_VERSION}&c=${CLIENT_NAME}&f=json`;
  }

  buildUrl(method: string, params: Params = {}): string {
    const search = new URLSearchParams();
    search.set('u', this.creds.user);
    search.set('t', this.creds.token);
    search.set('s', this.creds.salt);
    search.set('v', API_VERSION);
    search.set('c', CLIENT_NAME);
    search.set('f', 'json');
    for (const [key, value] of Object.entries(params)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const v of value) search.append(key, String(v));
      } else {
        search.set(key, String(value));
      }
    }
    return `${this.creds.server}/rest/${method}?${search.toString()}`;
  }

  getCoverArt(id: string | undefined, size = 600): string {
    if (!id) return '';
    return this.buildUrl('getCoverArt', { id, size });
  }

  stream(id: string, choice: TranscodeFormat = 'original'): string {
    return this.buildUrl('stream', { id, ...transcodeParams(choice) });
  }

  download(id: string): string {
    return this.buildUrl('download', { id });
  }

  /* ----- request ----- */

  async call<T>(method: string, params: Params = {}): Promise<T> {
    let res: Response;
    try {
      res = await fetch(this.buildUrl(method, params), { method: 'GET' });
    } catch {
      throw new TypeError('network');
    }
    if (!res.ok) {
      throw new SubsonicError(`The server answered ${res.status}.`);
    }
    let json: Envelope;
    try {
      json = (await res.json()) as Envelope;
    } catch {
      throw new SubsonicError('The server did not answer with JSON.');
    }
    const body = json['subsonic-response'];
    if (!body) throw new SubsonicError('This does not look like a Subsonic server.');
    if (body.status !== 'ok') {
      const code = body.error?.code;
      const message =
        (code !== undefined ? ERROR_TEXT[code] : undefined) ??
        body.error?.message ??
        'The server rejected the request.';
      throw new SubsonicError(message, code);
    }
    return body as unknown as T;
  }

  /* ----- ping / auth check ----- */

  async ping(): Promise<void> {
    await this.call('ping');
  }

  /* ----- browse ----- */

  async getArtists(): Promise<Artist[]> {
    const key = cacheKey(this.creds.user, this.creds.server, 'artists');
    return cached(key, async () => {
      const res = await this.call<{
        artists?: { index?: { artist?: Artist[] }[] };
      }>('getArtists');
      const out: Artist[] = [];
      for (const index of res.artists?.index ?? []) {
        for (const artist of index.artist ?? []) out.push(artist);
      }
      return out;
    });
  }

  async getArtist(id: string): Promise<Artist> {
    const key = cacheKey(this.creds.user, this.creds.server, `artist.${id}`);
    return cached(key, async () => {
      const res = await this.call<{ artist?: Artist }>('getArtist', { id });
      if (!res.artist) throw new SubsonicError('Artist not found.', 70);
      return res.artist;
    });
  }

  async getAlbum(id: string): Promise<Album> {
    const key = cacheKey(this.creds.user, this.creds.server, `album.${id}`);
    return cached(key, async () => {
      const res = await this.call<{ album?: Album }>('getAlbum', { id });
      if (!res.album) throw new SubsonicError('Album not found.', 70);
      return res.album;
    });
  }

  /** Cache name shared by getAlbumList2 and peekAlbumList2, so both ask for the same key. */
  private albumList2Name(type: AlbumListType, opts: AlbumListOptions = {}): string {
    const size = opts.size ?? 30;
    const offset = opts.offset ?? 0;
    return `albumList2.${type}.${size}.${offset}.${opts.fromYear ?? ''}.${opts.toYear ?? ''}.${opts.genre ?? ''}`;
  }

  /** Last cached page for an album list, without a network request. */
  peekAlbumList2(type: AlbumListType, opts: AlbumListOptions = {}): Album[] | null {
    return this.peek<Album[]>(this.albumList2Name(type, opts));
  }

  async getAlbumList2(
    type: AlbumListType,
    opts: AlbumListOptions = {},
  ): Promise<Album[]> {
    const size = opts.size ?? 30;
    const offset = opts.offset ?? 0;
    const key = cacheKey(this.creds.user, this.creds.server, this.albumList2Name(type, opts));
    return cached(key, async () => {
      const res = await this.call<{ albumList2?: { album?: Album[] } }>('getAlbumList2', {
        type,
        size,
        offset,
        fromYear: opts.fromYear,
        toYear: opts.toYear,
        genre: opts.genre,
      });
      return res.albumList2?.album ?? [];
    });
  }

  async getRandomSongs(size = 50): Promise<Song[]> {
    const res = await this.call<{ randomSongs?: { song?: Song[] } }>('getRandomSongs', { size });
    return res.randomSongs?.song ?? [];
  }

  /** Navidrome's most played songs for an artist (used when the local log has no plays). */
  async getTopSongs(artist: string, count = 10): Promise<Song[]> {
    const key = cacheKey(this.creds.user, this.creds.server, `topSongs.${artist}.${count}`);
    return cached(key, async () => {
      const res = await this.call<{ topSongs?: { song?: Song[] } }>('getTopSongs', {
        artist,
        count,
      });
      return res.topSongs?.song ?? [];
    });
  }

  /** Cache name shared by search3 and peekSearch3, so both ask for the same key. */
  private search3Name(query: string, opts: SearchOptions = {}): string {
    return `search3.${query}.${opts.artistCount ?? 20}.${opts.albumCount ?? 30}.${opts.songCount ?? 40}.${opts.artistOffset ?? 0}.${opts.albumOffset ?? 0}.${opts.songOffset ?? 0}`;
  }

  /** Last cached search response, without a network request. */
  peekSearch3(query: string, opts: SearchOptions = {}): SearchResult | null {
    return this.peek<SearchResult>(this.search3Name(query, opts));
  }

  async search3(query: string, opts: SearchOptions = {}): Promise<SearchResult> {
    const run = async (): Promise<SearchResult> => {
      const res = await this.call<{ searchResult3?: SearchResult }>('search3', {
        query,
        artistCount: opts.artistCount ?? 20,
        albumCount: opts.albumCount ?? 30,
        songCount: opts.songCount ?? 40,
        artistOffset: opts.artistOffset,
        albumOffset: opts.albumOffset,
        songOffset: opts.songOffset,
      });
      return res.searchResult3 ?? {};
    };
    // Only the library's empty-query browse is cached; typed searches are one-off and would fill
    // the small localStorage cache.
    if (!query) {
      return cached(cacheKey(this.creds.user, this.creds.server, this.search3Name(query, opts)), run);
    }
    return run();
  }

  /* ----- playlists ----- */

  async getPlaylists(): Promise<Playlist[]> {
    const key = cacheKey(this.creds.user, this.creds.server, 'playlists');
    return cached(key, async () => {
      const res = await this.call<{ playlists?: { playlist?: Playlist[] } }>('getPlaylists');
      return res.playlists?.playlist ?? [];
    });
  }

  async getPlaylist(id: string): Promise<Playlist> {
    const key = cacheKey(this.creds.user, this.creds.server, `playlist.${id}`);
    return cached(key, async () => {
      const res = await this.call<{ playlist?: Playlist }>('getPlaylist', { id });
      if (!res.playlist) throw new SubsonicError('Playlist not found.', 70);
      return res.playlist;
    });
  }

  async createPlaylist(name: string, songIds: string[] = []): Promise<void> {
    await this.call('createPlaylist', { name, songId: songIds });
    this.invalidate();
  }

  async updatePlaylist(opts: {
    playlistId: string;
    name?: string;
    comment?: string;
    isPublic?: boolean;
    addSongIds?: string[];
    removeIndexes?: number[];
  }): Promise<void> {
    await this.call('updatePlaylist', {
      playlistId: opts.playlistId,
      name: opts.name,
      comment: opts.comment,
      public: opts.isPublic,
      songIdToAdd: opts.addSongIds,
      songIndexToRemove: opts.removeIndexes,
    });
    this.invalidate();
  }

  async deletePlaylist(id: string): Promise<void> {
    await this.call('deletePlaylist', { id });
    this.invalidate();
  }

  /* ----- stars and ratings ----- */

  async star(opts: { id?: string; albumId?: string; artistId?: string }): Promise<void> {
    await this.call('star', opts);
    this.invalidate();
  }

  async unstar(opts: { id?: string; albumId?: string; artistId?: string }): Promise<void> {
    await this.call('unstar', opts);
    this.invalidate();
  }

  async setRating(id: string, rating: number): Promise<void> {
    await this.call('setRating', { id, rating });
    this.invalidate();
  }

  async getStarred2(): Promise<{ artist: Artist[]; album: Album[]; song: Song[] }> {
    const key = cacheKey(this.creds.user, this.creds.server, 'starred2');
    return cached(key, async () => {
      const res = await this.call<{
        starred2?: { artist?: Artist[]; album?: Album[]; song?: Song[] };
      }>('getStarred2');
      return {
        artist: res.starred2?.artist ?? [],
        album: res.starred2?.album ?? [],
        song: res.starred2?.song ?? [],
      };
    });
  }

  /* ----- lyrics (OpenSubsonic) ----- */

  async getLyricsBySongId(id: string): Promise<StructuredLyrics[]> {
    try {
      const res = await this.call<{ lyricsList?: { structuredLyrics?: StructuredLyrics[] } }>(
        'getLyricsBySongId',
        { id },
      );
      return res.lyricsList?.structuredLyrics ?? [];
    } catch {
      return [];
    }
  }

  /* ----- contract conversion ----- */

  toTrackItem(song: Song, choice: TranscodeFormat = 'original'): TrackItem {
    const coverId = song.coverArt ?? song.albumId ?? song.id;
    const params = transcodeParams(choice);
    const item: TrackItem = {
      id: song.id,
      title: song.title || 'Untitled',
      artist: song.artist ?? 'Unknown artist',
      album: song.album ?? '',
      durationMs: Math.round((song.duration ?? 0) * 1000),
      streamUrl: this.stream(song.id, choice),
      suffix: params.format ?? song.suffix,
      starred: Boolean(song.starred),
    };
    if (song.track !== undefined) item.trackNumber = song.track;
    if (song.samplingRate) item.sampleRate = song.samplingRate;
    if (song.bitDepth) item.bitDepth = song.bitDepth;
    if (params.maxBitRate) {
      item.bitrateKbps = params.maxBitRate;
      item.transcoded = true;
      if (song.suffix) item.originalSuffix = song.suffix;
      if (song.bitRate) item.originalBitrateKbps = song.bitRate;
    } else {
      if (song.bitRate) item.bitrateKbps = song.bitRate;
      item.transcoded = false;
    }
    if (song.albumId) item.albumId = song.albumId;
    if (song.artistId) item.artistId = song.artistId;
    if (song.artists?.length) {
      const artists = song.artists
        .map((artist) => ({ id: artist.id, name: artist.name?.trim() }))
        .filter((artist): artist is { id?: string; name: string } => Boolean(artist.name));
      if (artists.length) item.artists = artists;
    }
    if (coverId) item.coverUrl = this.getCoverArt(coverId, 600);
    item.downloadUrl = this.download(song.id);
    if (song.replayGain?.trackGain !== undefined) item.replayGainTrack = song.replayGain.trackGain;
    if (song.replayGain?.albumGain !== undefined) item.replayGainAlbum = song.replayGain.albumGain;
    return item;
  }
}

/** Verify a server/username/password and return the credentials to store. */
export async function connect(
  server: string,
  user: string,
  password: string,
): Promise<Credentials> {
  const creds = credentialsFor(server, user, password);
  if (!creds.server) throw new SubsonicError('Enter the server address.');
  if (!creds.user) throw new SubsonicError('Enter your username.');
  if (!password) throw new SubsonicError('Enter your password.');
  const client = new Subsonic(creds);
  await client.ping();
  return creds;
}
