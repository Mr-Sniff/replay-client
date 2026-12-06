/** Playback and download actions shared by all screens. */

import { ReplayPlayer } from './native/player';
import type { DownloadGroup, DownloadedTrack, PlayContext, TrackItem } from './native/player';
import type { Album, Song } from './api/subsonic';
import { auth } from './stores/auth.svelte';
import { settings } from './stores/settings.svelte';
import { player } from './stores/player.svelte';
import { library } from './stores/library.svelte';
import { downloads } from './stores/downloads.svelte';
import { toast } from './stores/toast.svelte';
import { friendlyError } from './api/subsonic';

export function trackOf(song: Song): TrackItem {
  return auth.require().toTrackItem(song, settings.formatFor(player.network));
}

export function tracksOf(songs: Song[]): TrackItem[] {
  return songs.map(trackOf);
}

/** Turn a queue item or a play record's track back into a Song for the action sheet. */
export function songFromTrack(track: {
  id?: string;
  navidromeId?: string;
  title: string;
  artist?: string;
  album?: string;
  albumId?: string;
  artistId?: string;
  artists?: { id?: string; name: string }[];
  durationMs?: number;
  suffix?: string;
  starred?: boolean;
}): Song {
  return {
    id: track.id ?? track.navidromeId ?? '',
    title: track.title,
    artist: track.artist,
    album: track.album,
    albumId: track.albumId,
    artistId: track.artistId,
    artists: track.artists,
    suffix: track.suffix,
    duration: track.durationMs ? Math.round(track.durationMs / 1000) : undefined,
    starred: track.starred ? new Date().toISOString() : undefined,
  };
}

/** Play a list; startIndex picks the song, shuffle true randomises the order. */
export async function playSongs(
  songs: Song[],
  startIndex = 0,
  opts: {
    shuffle?: boolean;
    reason?: 'clickrow' | 'trackdone' | 'appload';
    context?: PlayContext;
  } = {},
): Promise<void> {
  if (!songs.length) return;
  try {
    await ReplayPlayer.setQueue({
      items: tracksOf(songs),
      startIndex: Math.round(Math.max(0, Math.min(songs.length - 1, startIndex))),
      shuffle: opts.shuffle ?? false,
      reason: opts.reason ?? 'clickrow',
      context: opts.context,
    });
  } catch (err) {
    toast.error(friendlyError(err));
  }
}

export async function shuffleSongs(songs: Song[], context?: PlayContext): Promise<void> {
  if (!songs.length) return;
  await playSongs(songs, Math.floor(Math.random() * songs.length), { shuffle: true, context });
}

export async function playNext(songs: Song[], context?: PlayContext): Promise<void> {
  if (!songs.length) return;
  try {
    await ReplayPlayer.addNext({ items: tracksOf(songs), context });
    toast.show(songs.length === 1 ? 'Playing next' : `${songs.length} songs play next`);
  } catch (err) {
    toast.error(friendlyError(err));
  }
}

export async function addToQueue(songs: Song[], context?: PlayContext): Promise<void> {
  if (!songs.length) return;
  try {
    await ReplayPlayer.addToQueue({ items: tracksOf(songs), context });
    toast.show(songs.length === 1 ? 'Added to queue' : `${songs.length} songs added to queue`);
  } catch (err) {
    toast.error(friendlyError(err));
  }
}

export async function setSongStar(song: Song, starred: boolean): Promise<void> {
  const client = auth.require();
  if (starred) await client.star({ id: song.id });
  else await client.unstar({ id: song.id });
  song.starred = starred ? new Date().toISOString() : undefined;
  library.setStar(song.id, starred);
  void ReplayPlayer.noteRating({ songId: song.id, starred }).catch(() => undefined);
}

export async function setAlbumStar(album: Album, starred: boolean): Promise<void> {
  const client = auth.require();
  if (starred) await client.star({ albumId: album.id });
  else await client.unstar({ albumId: album.id });
  album.starred = starred ? new Date().toISOString() : undefined;
  library.setStar(album.id, starred);
}

export async function rateSong(song: Song, rating: number): Promise<void> {
  await auth.require().setRating(song.id, rating);
  song.userRating = rating;
  void ReplayPlayer.noteRating({ songId: song.id, rating }).catch(() => undefined);
}

export async function addSongToPlaylist(playlistId: string, songId: string): Promise<void> {
  await auth.require().updatePlaylist({ playlistId, addSongIds: [songId] });
}

/**
 * Ask Replay to word-sync every song (album/playlist/artist menus). The server skips songs that
 * are already synced or queued, so sending the whole list is safe.
 */
export async function requestWordSyncFor(songs: Song[]): Promise<void> {
  if (!songs.length) return;
  let queued = 0;
  let already = 0;
  let failed = 0;
  toast.show(`Requesting word sync for ${songs.length} ${songs.length === 1 ? 'song' : 'songs'}…`);
  for (const song of songs) {
    try {
      const { status } = await ReplayPlayer.requestWordSync({
        songId: song.id,
        title: song.title,
        artist: song.artist ?? '',
        album: song.album,
      });
      if (status === 'done') already += 1;
      else queued += 1;
    } catch {
      failed += 1;
    }
  }
  const parts = [`${queued} queued`];
  if (already) parts.push(`${already} already synced`);
  if (failed) parts.push(`${failed} failed`);
  if (failed && !queued && !already) toast.error('Could not reach Replay for word sync.');
  else toast.show(`Word sync: ${parts.join(' · ')}`);
}

export async function downloadSongs(songs: Song[], group: DownloadGroup): Promise<void> {
  if (!songs.length) return;
  try {
    const items = tracksOf(songs);
    await ReplayPlayer.download({ items, group });
    downloads.noteBatch(items.map((item) => item.id));
    toast.show(`Downloading ${group.name}`);
  } catch (err) {
    toast.error(friendlyError(err));
  }
}

export async function downloadAlbum(album: Album): Promise<void> {
  if (!album.song?.length) {
    try {
      const full = await auth.require().getAlbum(album.id);
      album.song = full.song;
    } catch (err) {
      toast.error(friendlyError(err));
      return;
    }
  }
  if (!album.song?.length) return;
  await downloadSongs(album.song, { type: 'album', id: album.id, name: album.name });
}

export async function downloadPlaylist(
  playlistId: string,
  name: string,
  songs: Song[],
): Promise<void> {
  await downloadSongs(songs, { type: 'playlist', id: playlistId, name });
}

export async function downloadTrack(song: Song): Promise<void> {
  await downloadSongs([song], { type: 'track', id: song.id, name: song.title });
}

export async function removeDownloads(ids: string[]): Promise<void> {
  if (!ids.length) return;
  try {
    await ReplayPlayer.deleteDownloads({ ids });
    await downloads.refresh();
    toast.show(ids.length === 1 ? 'Download removed' : `${ids.length} downloads removed`);
  } catch (err) {
    toast.error(friendlyError(err));
  }
}

/** Cancel queued or in-progress downloads without treating them as failures. */
export async function cancelDownloads(ids: string[]): Promise<void> {
  if (!ids.length) return;
  try {
    await ReplayPlayer.deleteDownloads({ ids });
    await downloads.refresh();
    toast.show(ids.length === 1 ? 'Download cancelled' : `${ids.length} downloads cancelled`);
  } catch (err) {
    toast.error(friendlyError(err));
  }
}

/** Re-queue failed downloads; the native manager resets FAILED rows to queued. */
export async function retryDownloads(tracks: DownloadedTrack[]): Promise<void> {
  if (!tracks.length) return;
  try {
    await ReplayPlayer.download({
      items: tracks.map((track) => track.item),
      group: { type: 'track', id: 'retry', name: 'Retried downloads' },
    });
    downloads.noteBatch(tracks.map((track) => track.id));
    await downloads.refresh();
    toast.show(
      `Retrying ${tracks.length} ${tracks.length === 1 ? 'download' : 'downloads'}`,
    );
  } catch (err) {
    toast.error(friendlyError(err));
  }
}
