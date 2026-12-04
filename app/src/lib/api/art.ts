/** Cover-art URL helpers. Everything is real Navidrome art. */

import type { Album, Artist, Playlist, Song } from './subsonic';
import { Capacitor } from '@capacitor/core';
import { auth } from '../stores/auth.svelte';

/**
 * URL the WebView itself can load. On Android the WebView refuses requests from the app page to
 * private-network hosts (a Tailscale or LAN Navidrome), while native networking is fine. Capacitor's
 * built-in HTTP proxy route fetches the URL natively and serves it from the app's own origin, which
 * also keeps canvases untainted. In a browser the URL is used as is.
 */
export function viewUrl(url: string): string {
  if (!url || !Capacitor.isNativePlatform() || url.includes('/_capacitor_http_interceptor_')) return url;
  if (!/^https?:/i.test(url)) return url;
  return `${window.location.origin}/_capacitor_http_interceptor_?u=${encodeURIComponent(url)}`;
}

export function coverArt(id: string | undefined, size = 400): string {
  const client = auth.client;
  if (!id || !client) return '';
  return viewUrl(client.getCoverArt(id, size));
}

export function albumArt(album: Album | null | undefined, size = 400): string {
  if (!album) return '';
  return coverArt(album.coverArt ?? album.id, size);
}

export function songArt(song: Song | null | undefined, size = 200): string {
  if (!song) return '';
  return coverArt(song.coverArt ?? song.albumId ?? song.id, size);
}

export function artistArt(artist: Artist | null | undefined, size = 300): string {
  if (!artist) return '';
  return coverArt(artist.coverArt ?? artist.id, size);
}

export function playlistArt(playlist: Playlist | null | undefined, size = 300): string {
  if (!playlist) return '';
  return coverArt(playlist.coverArt ?? playlist.id, size);
}

/** Up to four distinct album covers, for the 2×2 playlist collage. */
export function collageForSongs(songs: Song[] | null | undefined, size = 240): string[] {
  if (!songs?.length) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const song of songs) {
    const id = song.coverArt ?? song.albumId ?? song.id;
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push(coverArt(id, size));
    if (out.length >= 4) break;
  }
  return out;
}

/** Playlist cover: Navidrome's own when it has one, otherwise the first four album covers. */
export function playlistCoverUrls(
  playlist: Playlist | null | undefined,
  entries: Song[] | null | undefined,
  size = 240,
): string[] {
  if (!playlist) return [];
  if (playlist.coverArt) return [coverArt(playlist.coverArt, size)];
  const collage = collageForSongs(entries, size);
  if (collage.length) return collage;
  return [coverArt(playlist.id, size)].filter(Boolean);
}
