<script lang="ts">
  import type { TranscodeFormat } from '../../api/subsonic';
  import { TRANSCODE_OPTIONS } from '../../api/subsonic';
  import { settings } from '../../stores/settings.svelte';

  function setReplayGain(value: string): void {
    void settings.patch({ replayGain: value as 'off' | 'track' | 'album' });
  }

  function setPreamp(value: string): void {
    const n = Number(value);
    void settings.patch({ preampDb: Number.isFinite(n) ? Math.max(-12, Math.min(12, n)) : 0 });
  }

  function setFormat(key: 'wifiFormat' | 'mobileFormat', value: string): void {
    const format = value as TranscodeFormat;
    if (key === 'wifiFormat') void settings.patch({ wifiFormat: format });
    else void settings.patch({ mobileFormat: format });
  }

  const LYRICS_OFFSETS = [-300, -250, -200, -150, -100, -50, 0, 50, 100, 150, 200, 250, 300];

  function offsetLabel(ms: number): string {
    if (ms === 0) return 'Default';
    return ms > 0 ? `${ms} ms earlier` : `${-ms} ms later`;
  }

  function setLyricsOffset(value: string): void {
    const n = Number(value);
    void settings.patch({ lyricsOffsetMs: Number.isFinite(n) ? Math.max(-300, Math.min(300, n)) : 0 });
  }

  function setBackgroundMotion(value: string): void {
    void settings.patch({ backgroundMotion: value as 'system' | 'always' | 'off' });
  }

  function setDotsFollow(value: string): void {
    void settings.patch({ dotsFollow: value as 'voice' | 'whole' });
  }
</script>

<section class="settings-card">
  <h2 class="h2">Playback</h2>
  <div class="setting-row">
    <label class="setting-name" for="rg">ReplayGain</label>
    <select id="rg" class="select" value={settings.s.replayGain} onchange={(e) => setReplayGain(e.currentTarget.value)}>
      <option value="off">Off</option>
      <option value="track">Track</option>
      <option value="album">Album</option>
    </select>
  </div>
  <div class="setting-row">
    <label class="setting-name" for="preamp">Pre-amp (dB)</label>
    <input id="preamp" class="input slim" type="number" min="-12" max="12" step="1" value={settings.s.preampDb} onchange={(e) => setPreamp(e.currentTarget.value)} />
  </div>
  <div class="setting-row">
    <label class="setting-name" for="wifi-format">On Wi-Fi</label>
    <select id="wifi-format" class="select" value={settings.s.wifiFormat} onchange={(e) => setFormat('wifiFormat', e.currentTarget.value)}>
      {#each TRANSCODE_OPTIONS as option (option.value)}
        <option value={option.value}>{option.label}</option>
      {/each}
    </select>
  </div>
  <div class="setting-row">
    <label class="setting-name" for="mobile-format">On mobile data</label>
    <select id="mobile-format" class="select" value={settings.s.mobileFormat} onchange={(e) => setFormat('mobileFormat', e.currentTarget.value)}>
      {#each TRANSCODE_OPTIONS as option (option.value)}
        <option value={option.value}>{option.label}</option>
      {/each}
    </select>
  </div>
  <p class="setting-note">
    “Original” streams the file untouched. Opus and MP3 are converted by Navidrome on the fly.
  </p>
  <div class="setting-row">
    <label class="setting-name" for="lyrics-offset">Lyrics timing</label>
    <select
      id="lyrics-offset"
      class="select"
      value={String(settings.s.lyricsOffsetMs ?? 0)}
      onchange={(e) => setLyricsOffset(e.currentTarget.value)}
    >
      {#each LYRICS_OFFSETS as ms (ms)}
        <option value={String(ms)}>{offsetLabel(ms)}</option>
      {/each}
    </select>
  </div>
  <p class="setting-note">
    Shifts synced lyrics against the music. If words light up after they are sung, pick “earlier”;
    if they come too soon, pick “later”. Bluetooth headphones usually need earlier.
  </p>
</section>

<section class="settings-card">
  <h2 class="h2">Background</h2>
  <div class="setting-row">
    <label class="setting-name" for="bg-motion">Animation</label>
    <select
      id="bg-motion"
      class="select"
      value={settings.s.backgroundMotion}
      onchange={(e) => setBackgroundMotion(e.currentTarget.value)}
    >
      <option value="system">Follow system</option>
      <option value="always">Always</option>
      <option value="off">Off</option>
    </select>
  </div>
  <div class="setting-row">
    <label class="setting-name" for="dots-follow">Dots follow</label>
    <select
      id="dots-follow"
      class="select"
      value={settings.s.dotsFollow}
      onchange={(e) => setDotsFollow(e.currentTarget.value)}
    >
      <option value="voice">Voice</option>
      <option value="whole">Whole song</option>
    </select>
  </div>
  <p class="setting-note">
    The halftone dots behind Home and Now playing. “Follow system” honours the reduced-motion
    preference; “Always” animates even on desktops that ask for less motion. Desktop starts on
    Always, phones on Follow system. On Now playing, “Dots follow” sets what makes them swell:
    the singing voice (instruments behind it matter less) or the whole song's loudness.
  </p>
</section>
