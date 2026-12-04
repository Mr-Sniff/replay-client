# proto-3f — the pick: 3d-e evolved

Base: a full copy of `design/proto-3d-e.html` ("Halftone print"), the user's favourite. Keep its
look (dark flat UI, halftone language, floating dark control panel on Now playing), the tracking
simulation, and BRIEF.md polish rules. Output: `design/proto-3f.html`.

## Sample album art (real photos)
Covers are now real images. In the script, declare exactly this line and use it for every cover:

    const ART = {/*ART_DATA*/};

I (the reviewer) will inject the data URLs afterwards; keys are `"1069"`, `"1080"`, `"1011"`,
`"64"`, `"1074"`, `"338"`. Until then, fall back to the existing generated stand-ins when a key is
missing, so the file still works. Map the six albums: Helen Sun → 1069 (orange jellyfish on deep
blue), Glass Hours → 1080 (red strawberries), Low Season → 1011 (woman in canoe on teal lake),
Salt & Signal → 64 (portrait, warm light), Kitefall → 1074 (lioness, brown/olive),
Northern Rooms → 338 (hooded figure, grey sea). Load each into an `Image` and use it as the source
for every pixel effect (palette, halftone). Rename nothing else.

## Navigation: 4 tabs
Home · Search · Library · Activity. The tab bar and the mini player both FLOAT, styled exactly like
the Now-playing floating control panel (same dark fill, radius, padding, hairline): the mini player
is a floating panel 12 px above a floating tab bar, both 12 px from the screen sides.

- **Home:** as 3d-e.
- **Search (new):** large search field at top (auto-focus when the tab opens), recent searches as
  chips when empty, live results while typing from the sample data, grouped: Top result (big card),
  Songs, Albums, Artists, Playlists. Tapping plays or opens the item.
- **Library:** segmented control Playlists (DEFAULT) · Albums · Artists · Tracks. A sort button
  opens a small sheet: Recently added, Recently played, Most played (from the log), A–Z; Albums also
  Year; Tracks also Duration. Sorting really reorders. Add 5 sample playlists (names like "Late
  trains", "Sunday reset", "Gym, but quiet", "Starred", "Most played") whose cover is a 2×2 collage
  of its tracks' album art. Playlist page like the album page. Artists list with round photos (use
  the artist's album art cropped round).
- **Activity (merges Log + Stats):** top: the stats summary (minutes today/week, streams vs skips,
  top artist) as compact cards and the hour dot-chart; below: the listening log with its filters,
  live Now row, expandable rows + raw JSON. One scrolling screen.

## Now playing (the signature)
- Full-screen **animated dot matrix** generated from the current cover: a 45° grid of dots over the
  whole screen where EACH DOT TAKES THE COVER'S COLOUR at that position (sample the cover stretched
  to cover the screen, slightly blurred), and its radius follows the pixel's brightness (halftone).
  Dots on near-black #0b0b0e.
- Animation (one canvas, requestAnimationFrame, ~30 fps, precomputed per-cell colour/tone): while
  playing, a slow travelling wave modulates dot radius (±25%) plus a gentle "breath" every ~1.8 s;
  when paused, ease to still. Stop the loop when Now playing is closed. Respect reduced motion.
- The real cover image sits in the MIDDLE of the screen on top of the matrix (≈ 260 px, 20 px
  radius, subtle 1 px hairline), the dots around it continue the cover's colours.
- Floating control panel at the bottom (from 3d-e): title, artist, dot progress, transport.
- **Swipe up** on the panel (drag the handle, or tap it) expands it into a tall sheet with tabs
  **Info · Queue · Lyrics**: Info = album, year, format, your play count, first/last played and
  this play's live tracking record; Queue = up next list (tap to skip to, remove); Lyrics = synced
  fake lyrics with the current line highlighted. Swipe down / tap the handle to collapse. Use
  pointer events with velocity so it feels like a real sheet.

## Done
Everything above works in a browser with no console errors; it looks finished.
