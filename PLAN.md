# Replay Player — plan

A music player for Android and PC that streams from your Navidrome server, downloads music for
offline use, looks like the Replay web app, and has Replay's tracking built in.

Status: plan only. Nothing is built yet. A long project: plan for months, not weeks.

## Goals
1. **A daily player:**
   - streaming and downloads;
   - background playback, lock screen and Bluetooth controls;
   - gapless, ReplayGain, queue, playlists and search.
2. **Replay's look:**
   - dark background, the slowly moving fluid background (`fluid.js`);
   - one accent per section, glow text;
   - the big type and the observational lines.
3. **Tracking built in:** every play is recorded with exact listening time, offline included, in the
   [shared event format](../replay-tracker/EVENTS.md). It syncs to Replay once the server can be
   reached.
4. **Replay inside the player:** your stats, the monthly and yearly stories, "On this day".

## Key decision: how to build it

The web app's look comes from HTML, CSS and WebGL (`fluid.js`, `theme.js`). The cheapest way to look
*exactly* the same is to reuse that code. Playback, though, has to be native, or Android stops it in
the background.

**Recommended: shared web interface + native audio engine on each platform**

| | Android | PC (Windows/Linux) |
|---|---|---|
| Shell | Capacitor (Android WebView) | Tauri 2 |
| Interface | shared: TypeScript + Svelte (or Solid), Replay's CSS, `fluid.js`, `theme.js` | same |
| Playback | **Media3 / ExoPlayer** in a `MediaSessionService` (Kotlin plugin) | **libmpv** (Rust) |
| Comes with the playback engine | lock screen, notification, Bluetooth, Android Auto, audio focus, gapless | gapless, ReplayGain, all formats incl. FLAC |
| Downloads | WorkManager → app storage | Rust download manager → music folder |
| Database | SQLite (Capacitor SQLite) | SQLite (Rust) |

- **Why:** one interface for both platforms that looks exactly like Replay, without reimplementing the
  fluid background. Media3 gives all the Android "usual stuff" out of the box.
- **Cost:** a bridge between the interface and the native engine (commands plus a stream of playback
  state). You have to keep two small native parts.

**Other options considered**
- **Flutter:** one codebase and smooth graphics. But the fluid background, the type and the glow
  have to be rebuilt from scratch (as a fragment shader), and the look would drift from the web app.
- **Kotlin Multiplatform with Compose:** best on Android. Desktop support is weaker, and the look
  must be rebuilt.
- **Fork an open-source player** (Tempus for Android, Feishin for desktop): fastest to a working
  player. But they are two different codebases, restyling them is fighting their design, and you'd
  need to keep up with their updates.

## Shared code with Replay
- `shared/fluid.js` and `shared/theme.js` move into a small shared package used by the web app and
  the player.
- Story and stats code from `index.html` is split into modules (it's needed for the "Replay" tab in
  the player anyway).
- [EVENTS.md](../replay-tracker/EVENTS.md) is the same contract the Tracker uses. The player sends
  `source: "player-android" | "player-desktop"` and always includes `navidromeId`.

## Features by version

**v0.1, it plays (Android first)**
- Connect to Navidrome: server address, user, token auth with a salted password.
- Browse artists, albums and tracks. Search.
- Stream and play with Media3: background playback, lock screen, notification, Bluetooth buttons.
- Queue: play next, add to queue, shuffle, repeat.
- Tracking: play records, a local queue, sync to `/api/events`.

**v0.2, daily player**
- Download albums and playlists for offline play, with a storage limit and Wi-Fi-only option.
  Offline mode automatically uses downloaded songs.
- Gapless, ReplayGain (track or album), transcoding choice (original, or Opus/MP3 at a chosen bitrate
  over mobile data).
- Playlists: show, create and edit (Subsonic API).
- Star, rate, and recently played.

**v0.3, the Replay part**
- Home screen in Replay style: the fluid background follows the cover of the current song.
- "Replay" tab: stats, stories and Moments loaded from the Replay server, cached for offline.
- Now playing screen: big cover, glow title, lyrics (`getLyricsBySongId`, OpenSubsonic).

**v0.4, desktop**
- Tauri shell plus a libmpv engine with the same interface.
- Media keys and system media controls (SMTC on Windows, MPRIS on Linux), so the PC Tracker isn't
  needed there.

**Later**
- Android Auto and widgets.
- Cast, and syncing the queue between devices.
- Smart mixes built from Replay data ("songs you obsessed over a year ago").

## Tracking in the player (the improvement over the Tracker)
The player knows exactly what happens, so the records are exact:
- why a song started and ended;
- seeks;
- offline or online;
- the Navidrome id, so no matching is needed.

It also sends Navidrome's normal scrobble, at the user's own threshold, so Koito and Last.fm keep
working.

## Building and installing
- Android: build the APK in a Docker image on the server (Android SDK, Gradle) and sign it with your
  key. Get it from Replay's Admin tab. A later option is F-Droid-style auto-updates from your server.
- Desktop:
  - **Linux:** Tauri AppImage or .deb.
  - **Windows:** MSI. It must be built on Windows or in CI, since cross-compiling is fragile.
- Repository layout: `app/` (shared interface), `android/` (Capacitor plus Media3 plugin), `desktop/`
  (Tauri), `shared/` (theme, fluid, events).

## Open questions
- **PC OS:** Windows or Linux? This decides the desktop build setup.
- **Interface framework:** Svelte or Solid (both small and fast in a WebView) vs. staying with plain
  JS like Replay.
- **WebView performance:** check early on your phone that the fluid background plus long lists run
  smoothly in an Android WebView. Fallback: render the fluid at a lower resolution, or pause it while
  scrolling.
- **Order:** the Tracker is small and useful right away. Building it first also tests the event
  format and the server endpoint the player will use.

## First steps
1. **Prototype:** a Capacitor app with Replay's background and an album grid, plus a Media3 plugin
   that plays one Navidrome stream in the background. Check WebView smoothness and background
   playback on your phone. (1–2 sessions)
2. If it's smooth, continue with v0.1. If not, switch the interface to Flutter or Compose before
   building more.
