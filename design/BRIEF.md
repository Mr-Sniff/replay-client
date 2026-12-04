# Interactive design prototypes — shared brief

Five alternative designs for the Replay Player app. Each is ONE self-contained file
`design/proto-N.html` (inline CSS + JS, no frameworks, no build). The only remote resource allowed
is a Google Fonts `<link>`. No images: album covers are generated with CSS (gradients, shapes,
type) from each album's two colours below.

The current app was judged "unpolished and vibe coded". These prototypes exist to fix that. Polish
and consistency matter more than feature count.

## Frame
- Shown inside a chat panel 728 px wide. `html` and `body` have NO background colour and no
  margin beyond `margin:0`; centre one phone: `width:375px; height:812px; border-radius:44px;
  overflow:hidden; position:relative` with its own background. Nothing else on the page. Total
  page height about 830 px. Never use `vh` or `height:100%` on html/body.
- Inside the phone: a status-bar-height top inset (44 px), the scrolling content area
  (`overflow-y:auto`, scrollbar hidden), a mini player and a bottom tab bar (or the direction's
  equivalent). Content scrolls inside the phone, never the page.

## Must be interactive (vanilla JS, one state object, re-render on change)
1. **Tabs:** Home, Library, Log, Stats (Settings can be a stub). Screen changes animate
   (150–250 ms, ease-out, opacity/translate only).
2. **Library:** album grid → tap album → album page with track list → tap a track to play it
   (queue = that album). Back button returns.
3. **Mini player** → tap opens full-screen **Now playing** (slides up), with close button.
   Play/pause toggles; the progress advances in real time (1 s = 1 s, but add a "4×" speed toggle
   hidden as a small button so testers can see songs end). Tapping/dragging the progress bar seeks.
   Prev/next. Shuffle and repeat toggles (visual state).
4. **Tracking (the app's reason to exist), simulated faithfully:**
   - A play record opens when a song starts; `msPlayed` grows only while playing.
   - Next → closes with `reasonEnd:"fwdbtn"`, the next opens with `reasonStart:"fwdbtn"`.
     Prev → `backbtn`. Song ends by itself → `trackdone`/`trackdone`. Tapping a track in a list →
     `reasonStart:"clickrow"`. Seeking increments `seeks`.
   - ≥ 30 s played = "stream", otherwise "short".
5. **Log screen:** records grouped by day, newest first, the open record pinned on top as
   "Now" and updating every second. Filter chips: All / Streams / Skips. Each row shows time,
   title, artist, listened vs length (e.g. `2:41 / 3:05`) and a small visual of the fraction, and
   plain-language reasons ("Tapped → Skipped", "Auto → Finished"). Tap a row to expand: every
   field + the raw JSON record (monospace). Day total at the top of each group.
   Seed it with ~15 realistic past records across today and yesterday (mix of finished, skipped
   at 4–20 s, a 30-minute pause end, offline, downloaded, shuffle).
6. **Stats screen:** minutes today/week, streams vs skips, top 3 artists and songs, a 24-bar
   listening-by-hour chart. Computed from the records (including the ones made while testing).
7. **Home:** greeting/summary line computed from the records, recently played albums,
   continue-listening, one "observational line" (short wry sentence from the data).

## Polish rules (non-negotiable)
- Spacing only from the scale 4, 8, 12, 16, 20, 24, 32, 40, 48. Page side padding 20 px.
- A written type scale with at most 6 sizes, at most 2 font families. Times and numbers use
  `font-variant-numeric: tabular-nums`. Long titles truncate with ellipsis, never wrap into chaos.
- Define all colours as CSS custom properties at the top. One accent colour (plus neutrals) unless
  the direction says otherwise. Text contrast ≥ 4.5:1.
- Icons: inline SVG, one consistent style (24 px box, stroke 1.75, round caps), no emoji.
- Real `<button>` elements, ≥ 44 px touch targets, visible `:focus-visible`, `aria-label` on
  icon-only buttons. Pressed state (`:active` scale .97 or tint) on every tappable thing.
- Consistent radii (pick 2 values max + full round). Consistent hairline dividers.
- No generic "AI look": no purple-to-blue glow gradients on UI chrome, no glassmorphism unless the
  direction asks, no left-border accent cards, no random drop shadows. Every element aligned to
  the same left edge.
- Empty/edge states look intentional (e.g. no plays yet).

## Shared sample data (fictional)
Albums (title · artist · year · colours):
1. talk with your Teeth · Helen Sun · 2024 · #ff7a66 #6b3cff
2. Low Season · Marlow Reed · 2023 · #1f6f78 #0d1f2d
3. Glass Hours · Ova Lune · 2025 · #ffd166 #ef476f
4. Kitefall · Kestrel Bay · 2022 · #5ee6b0 #1b4b6b
5. Northern Rooms · The Quiet Assembly · 2021 · #e9e2d0 #3a3a3a
6. Salt & Signal · Pia Marr · 2025 · #9ad1ff #1c3f8f

Each album has 4–6 tracks with realistic names and durations between 2:05 and 5:10.

## Done
Opens in a browser with no console errors; every control above works; it looks like a product
a designer signed off, not a demo.
