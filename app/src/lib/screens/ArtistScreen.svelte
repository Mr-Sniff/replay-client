<script lang="ts">
  import { settings } from '../stores/settings.svelte';
  import type { Album, Artist, Song } from '../api/subsonic';
  import { friendlyError } from '../api/subsonic';
  import { auth } from '../stores/auth.svelte';
  import { player } from '../stores/player.svelte';
  import { plays } from '../stores/plays.svelte';
  import { ui } from '../stores/ui.svelte';
  import { toast } from '../stores/toast.svelte';
  import { autoDownload } from '../stores/auto-download.svelte';
  import { albumArt, artistArt } from '../api/art';
  import { humanDuration, plural } from '../format';
  import { knownArtistNames, normName, playArtists } from '../stats/compute';
  import type { PlayEvent } from '../native/player';
  import { addToQueue, downloadAlbum, playNext, playSongs, shuffleSongs, songFromTrack, requestWordSyncFor } from '../play';
  import Sheet from '../components/Sheet.svelte';
  import HalftoneHeader from '../components/HalftoneHeader.svelte';
  import Cover from '../components/Cover.svelte';
  import Icon from '../components/Icon.svelte';
  import AlbumCard from '../components/AlbumCard.svelte';
  import TrackRow from '../components/TrackRow.svelte';

  interface ArtistTopEntry {
    song: Song;
    ms: number;
    plays: number;
  }

  let { id }: { id: string } = $props();

  let artist = $state<Artist | null>(null);
  let loading = $state(true);
  let error = $state('');
  let starting = $state(false);

  const albums = $derived<Album[]>(artist?.album ?? []);
  const coverUrl = $derived(artistArt(artist, 800) || albumArt(albums[0], 800));
  const roundArt = $derived(albumArt(albums[0], 400) || artistArt(artist, 400));
  const trackCount = $derived(albums.reduce((sum, album) => sum + (album.songCount ?? 0), 0));
  const albumCount = $derived(artist?.albumCount ?? albums.length);
  const following = $derived(artist ? autoDownload.isFollowing('artist', artist.id) : false);
  /** All plays credited to this artist, collabs included (every listed artist gets the play). */
  const artistPlays = $derived.by((): PlayEvent[] => {
    const all = plays.merged(player.currentPlay);
    const name = normName(artist?.name ?? '');
    const artistId = artist?.id ?? '';
    if (!name) return [];
    const known = knownArtistNames(all);
    return all.filter((play) => {
      if (artistId && play.track.artistId === artistId) return true;
      return playArtists(play, known).some(
        (credited) => (artistId && credited.id === artistId) || normName(credited.name) === name,
      );
    });
  });

  const stats = $derived.by(() => {
    let ms = 0;
    let count = 0;
    for (const play of artistPlays) {
      ms += play.msPlayed;
      count++;
    }
    return { ms, plays: count };
  });

  /** The listener's own most-played tracks for this artist, from the local play log. */
  const topEntries = $derived.by(() => {
    const out: ArtistTopEntry[] = [];
    const name = artist?.name ?? '';
    const artistId = artist?.id ?? '';
    if (!name) return out;
    const bySong = new Map<string, ArtistTopEntry>();
    for (const play of artistPlays) {
      const key = play.track.navidromeId || `${play.track.title}::${play.track.album}`;
      let entry = bySong.get(key);
      if (!entry) {
        entry = { song: songFromTrack(play.track), ms: 0, plays: 0 };
        bySong.set(key, entry);
      }
      entry.ms += Math.max(0, play.msPlayed || 0);
      entry.plays += 1;
    }
    for (const entry of bySong.values()) out.push(entry);
    return out.sort((a, b) => b.ms - a.ms);
  });

  let topExpanded = $state(false);
  let topFallback = $state<Song[]>([]);
  let fallbackFor = '';
  let fallbackSeq = 0;

  /** No local plays yet: fall back to Navidrome's top songs for the artist. */
  $effect(() => {
    const name = artist?.name ?? '';
    if (topEntries.length) {
      if (fallbackFor) {
        fallbackFor = '';
        topFallback = [];
      }
      return;
    }
    if (!name || fallbackFor === name) return;
    fallbackFor = name;
    void loadTopSongs(name);
  });

  async function loadTopSongs(name: string): Promise<void> {
    const seq = ++fallbackSeq;
    try {
      const list = await auth.require().getTopSongs(name, 10);
      if (seq === fallbackSeq && fallbackFor === name) topFallback = list;
    } catch {
      if (seq === fallbackSeq && fallbackFor === name) topFallback = [];
    }
  }

  function minuteLabel(ms: number): string {
    const minutes = ms / 60000;
    return minutes < 1 ? '<1 min' : `${Math.round(minutes)} min`;
  }

  const topRows = $derived.by(() => {
    if (topEntries.length) {
      return topEntries.map((entry) => ({
        song: entry.song,
        meta: `${entry.plays} ${plural(entry.plays, 'play')} · ${minuteLabel(entry.ms)}` as string | undefined,
      }));
    }
    return topFallback.map((song) => ({ song, meta: undefined as string | undefined }));
  });
  const visibleTopRows = $derived(topRows.slice(0, topExpanded ? 10 : 5));
  const topIsLocal = $derived(topEntries.length > 0);

  function playTopSong(index: number): void {
    const list = topRows.map((row) => row.song);
    if (!list.length) return;
    void playSongs(list, index, {
      context: { type: 'artist', id: artist?.id, name: artist?.name },
    });
  }

  $effect(() => {
    const artistId = id;
    topExpanded = false;
    if (!artistId) return;
    void load(artistId);
  });

  async function load(artistId: string): Promise<void> {
    loading = true;
    error = '';
    try {
      artist = await auth.require().getArtist(artistId);
    } catch (err) {
      error = friendlyError(err);
    } finally {
      loading = false;
    }
  }

  /** Every album of the artist with its songs (fetched once, then reused). */
  async function fullAlbums(): Promise<Album[]> {
    const client = auth.require();
    const full = await Promise.all(
      albums.map(async (album) => (album.song?.length ? album : await client.getAlbum(album.id))),
    );
    for (const album of full) {
      const own = albums.find((a) => a.id === album.id);
      if (own && !own.song?.length) own.song = album.song;
    }
    return full;
  }

  /** Collect the artist's songs and run [use] on them, with the shared busy state and errors. */
  async function withSongs(use: (songs: Song[], full: Album[]) => Promise<void>): Promise<void> {
    if (!albums.length || starting) return;
    starting = true;
    try {
      const full = await fullAlbums();
      const songs = full.flatMap((album) => album.song ?? []);
      if (!songs.length) {
        toast.error('No tracks for this artist.');
        return;
      }
      await use(songs, full);
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      starting = false;
    }
  }

  const playAll = (): Promise<void> => withSongs((songs) => playSongs(songs, 0));
  const shuffleAll = (): Promise<void> => withSongs((songs) => shuffleSongs(songs));
  const nextAll = (): Promise<void> => withSongs((songs) => playNext(songs));
  const queueAll = (): Promise<void> => withSongs((songs) => addToQueue(songs));
  const downloadAll = (): Promise<void> =>
    withSongs(async (_songs, full) => {
      for (const album of full) await downloadAlbum(album);
    });

  let actionsOpen = $state(false);
  const wordSyncReady = $derived(Boolean(settings.s.replayServer && settings.s.replayToken));

  /** Run an action from the ⋯ sheet, closing the sheet first. */
  function act(action: () => unknown): void {
    actionsOpen = false;
    void action();
  }

  async function toggleAutoDownload(): Promise<void> {
    if (!artist) return;
    starting = true;
    try {
      if (following) {
        await autoDownload.unfollow('artist', artist.id);
        toast.show('Auto-download off');
      } else {
        const added = await autoDownload.follow({
          type: 'artist',
          id: artist.id,
          name: artist.name,
          songCount: trackCount,
        });
        toast.show(
          added ? `Auto-download on · ${added} ${plural(added, 'song')} queued` : 'Auto-download on',
        );
      }
    } catch (err) {
      toast.error(friendlyError(err));
    } finally {
      starting = false;
    }
  }
</script>

<main class="screen active">
  <div class="album-head artist-head">
    <HalftoneHeader url={coverUrl} seed={artist?.id ?? id} spacing={7} />
    <div class="album-scrim"></div>
    <button class="iconbtn album-back" aria-label="Back" onclick={() => ui.back()}>
      <Icon name="chevronLeft" size={24} />
    </button>
    {#if artist}
      <span class="artist-crisp"><Cover url={roundArt} alt="" eager /></span>
      <div class="album-head-info">
        <span class="eyebrow">Artist</span>
        <h1 class="album-title">{artist.name}</h1>
        <p class="album-meta">
          {albumCount} {plural(albumCount, 'album')} · {trackCount} {plural(trackCount, 'track')}
          {#if stats.plays} · {stats.plays} {plural(stats.plays, 'play')}{/if}
        </p>
        <div class="album-actions">
          <button class="pill" onclick={playAll} disabled={starting || !albums.length}>
            <Icon name="play" size={16} /> {starting ? 'Collecting…' : 'Play'}
          </button>
          <button class="iconbtn soft" aria-label="Shuffle artist" onclick={shuffleAll} disabled={starting || !albums.length}>
            <Icon name="shuffle" size={20} />
          </button>
          <button class="iconbtn soft" aria-label="Artist actions" onclick={() => (actionsOpen = true)}>
            <Icon name="more" size={20} />
          </button>
          <span class="mini-note">{stats.ms ? humanDuration(stats.ms) : 'No plays yet'}</span>
        </div>
      </div>
    {/if}
  </div>

  {#if loading}
    <div class="loading-row"><span class="spinner"></span> Finding the artist…</div>
  {:else if error}
    <div class="error-box">
      {error}
      <button class="text-btn accent" onclick={() => load(id)}>Try again</button>
    </div>
  {:else if artist}
    {#if visibleTopRows.length}
      <div class="sec-head">
        <h2 class="h2">{topIsLocal ? 'Your top songs' : 'Top songs'}</h2>
        <span class="mini-note">{topRows.length} {plural(topRows.length, 'track')}</span>
      </div>
      <div class="list top-songs">
        {#each visibleTopRows as row, i (row.song.id || `${row.song.title}:${i}`)}
          <TrackRow
            song={row.song}
            index={i}
            meta={row.meta}
            stagger={i < 12 ? i : 0}
            onplay={() => playTopSong(i)}
          />
        {/each}
      </div>
      {#if topRows.length > 5 && !topExpanded}
        <button class="show-all" onclick={() => (topExpanded = true)}>
          Show more
          <Icon name="chevronDown" size={18} />
        </button>
      {/if}
    {/if}

    <div class="sec-head"><h2 class="h2">Albums</h2><span class="mini-note">{albums.length} {plural(albums.length, 'release')}</span></div>
    {#if albums.length}
      <div class="grid">
        {#each albums as album, i (album.id)}
          <AlbumCard {album} stagger={i < 12 ? i : 0} />
        {/each}
      </div>
    {:else}
      <div class="empty"><Icon name="disc" size={24} /><p>The server lists no albums for this artist.</p></div>
    {/if}
  {/if}
</main>

<Sheet open={actionsOpen} title={artist?.name ?? 'Artist'} onclose={() => (actionsOpen = false)}>
  <div class="menu-actions">
    <button onclick={() => act(nextAll)} disabled={starting || !albums.length}>
      <Icon name="queued" /> Play next
    </button>
    <button onclick={() => act(queueAll)} disabled={starting || !albums.length}>
      <Icon name="queue" /> Add to queue
    </button>
    <button onclick={() => act(downloadAll)} disabled={starting || !albums.length}>
      <Icon name="download" /> Download all
    </button>
    <button class:is-in={following} onclick={() => act(toggleAutoDownload)} disabled={starting}>
      <Icon name="refresh" />
      <span class="grow">Auto-download</span>
      <span class="count">{following ? 'On' : 'Off'}</span>
    </button>
    {#if wordSyncReady}
      <button onclick={() => act(() => withSongs((songs) => requestWordSyncFor(songs)))} disabled={starting || !albums.length}>
        <Icon name="sparkle" /> Request word sync
      </button>
    {/if}
  </div>
</Sheet>
