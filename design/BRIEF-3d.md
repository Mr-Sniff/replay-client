# 3d branches — shared brief

Five branches of `design/proto-3d.html` (flat dark layout from 3a + halftone language from 3c):
`proto-3d-a.html` … `proto-3d-e.html`. Each starts as a full copy of proto-3d.html, keeps every
screen, interaction and the tracking simulation working, follows `design/BRIEF.md`, and then pushes
the design further in its own direction. The user said 3d "is not really anything special": each
branch must have a clear, memorable signature, not just recolouring.

## Rule 1: covers are real album art
In the real app, album and playlist covers are the album art from the server. So:
- Do NOT spend design on cover artwork. Replace the drawn motif covers with **photo stand-ins**:
  per album, render once on an offscreen canvas a photo-like image (soft blurred blobs in 3–4
  colours from the album palette, a lit gradient, a little film grain, maybe a dark silhouette
  shape), cached as a data URL and used in `<img>` tags exactly like a real cover would be.
- Every effect that "comes from the album" (colours, halftone, grain, streaks, blur backdrops)
  must be COMPUTED FROM THE COVER IMAGE PIXELS (draw the cover into a canvas, read pixels), never
  from hard-coded album colours. Write a small `extractPalette(img)` (k-means or bucketed average,
  return dominant + vivid + dark colours) and use it. That way the same code works on real art.

## Rule 2: what the user liked in their references (use the named parts in each branch)
- **A. Fitness app, lime on charcoal:** near-black background, charcoal rounded cards (24 px),
  a single lime accent #d4ff4f for active pills / progress / key numbers, big numerals with small
  units after them ("11 000 / 16 000"), concentric ring progress chart, pill segmented tabs, a
  giant numeral overlaid on a photo, full-width lime confirmation screen, Previous/Next pill pair.
- **B. Music home:** dark, lime pill filter chips, a big pastel card with a photo cut-out on its
  right, a floating dark capsule tab bar with the active item a lime circle, a soft coloured light
  leak in one top corner.
- **C. "Discover":** a solid yellow block header that the hero cover card overlaps, a vertical
  rotated label ("Your playlist") beside the card, a waveform progress bar (played bars in the
  accent, rest grey), a translucent rounded player card over the photo, round control buttons.
- **D. Now-playing cards:** each song's screen is ONE solid saturated colour taken from its art
  (blue, red, black, indigo), the art large at the top, a huge bold title that runs off the right
  edge, a white round play button, small round secondary buttons.
- **E. Slit-scan streaks:** vertical motion-blur streaks: an image smeared vertically into thin
  lines of colour (reds, oranges, dark wine), like a long-exposure scan.
- **F. Grainy B/W print:** soft blurred black and cream shapes covered in fine print grain.
- **G. Grainy gradient:** a soft lilac / blue / near-black blurred gradient with heavy fine noise.
- **H. Big art that fades into colour:** the album art fills the top of the screen full-bleed and
  fades into a solid background colour picked from the art; list or controls sit on that colour.

## Polish
Same rules as BRIEF.md. Keep Manrope unless the branch says otherwise. Effects render once per
album change (cached), never per frame, except where a branch says something animates — then use
one canvas and requestAnimationFrame, paused when off-screen.
