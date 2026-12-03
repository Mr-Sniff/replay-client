/*
 * Replay theme: one accent per section, and the background scenes that go with it.
 * Requires shared/fluid.js.
 *
 *   ReplayTheme.sections.artists.accent      → '#ff7a66'
 *   ReplayTheme.cover('artists')             → aura scene for the tab cover (light at the edges)
 *   ReplayTheme.story('artists', 3)          → scene for story slide 3 tinted with that accent
 *   ReplayTheme.detail(['#..', ...])         → hero scene for a detail page from cleaned cover colours
 *   ReplayTheme.apply('artists')             → sets --accent / --accent-soft / --accent-ink / --accent-dim / --accent-glow on <html>
 */
(function (global) {
  const S = {
    overview: { label: 'Overview', accent: '#a59bff' }, // lavender
    artists:  { label: 'Artists',  accent: '#ff7a66' }, // coral
    albums:   { label: 'Albums',   accent: '#ff5fc8' }, // magenta
    tracks:   { label: 'Tracks',   accent: '#c6f24e' }, // lime
    rhythm:   { label: 'Rhythm',   accent: '#5fe3c0' }, // mint
    replay:   { label: 'Replay',   accent: '#ffb877' }, // peach
    lab:      { label: 'Lab',      accent: '#f2f2f2' }, // white
    moments:  { label: 'Moments',  accent: '#ffc94d' }, // gold
    admin:    { label: 'Admin',    accent: '#7fb2ff' }, // sky
  };

  // Where the light comes from on each tab cover. Origins sit at or beyond the screen edges so the
  // centre stays dark; each section uses a different corner, so switching tabs makes the light travel.
  const COVER = {
    overview: { sources: [[.5, -.12], [-.1, .9], [1.1, .85]], weights: [1, .55, .45], shape: .1, freq: 30 },
    artists:  { sources: [[1.08, .1], [-.08, .95], [.5, 1.15]], weights: [1, .6, .3], shape: .25, freq: 26 },
    albums:   { sources: [[-.1, .15], [1.1, .9], [.5, -.15]], weights: [1, .55, .35], shape: .5, freq: 24 },
    tracks:   { sources: [[.5, 1.15], [1.1, .05], [-.1, .4]], weights: [1, .45, .4], shape: .15, freq: 34 },
    rhythm:   { sources: [[-.12, .5], [1.12, .5], [.5, -.15]], weights: [.9, .9, .25], shape: .05, freq: 40 },
    replay:   { sources: [[.5, -.15], [.5, 1.15], [1.1, .5]], weights: [1, .8, .3], shape: .35, freq: 28 },
    lab:      { sources: [[1.1, -.1], [-.1, 1.1], [.5, .5]], weights: [.8, .6, 0], shape: .7, freq: 22 },
    moments:  { sources: [[.85, -.12], [.1, 1.1], [1.12, .7]], weights: [1, .6, .35], shape: .45, freq: 30 },
    admin:    { sources: [[-.1, -.1], [1.1, 1.1], [.5, .5]], weights: [.9, .8, .2], shape: .35, freq: 32 },
  };
  const BASE = { warp: .8, speed: .3, squash: 1.15, glow: 1.05, reach: .95, aura: 1 };

  // Story slides: light is allowed into the middle (aura 0..0.6), and origins move a lot between slides.
  const STORY = [
    { sources: [[.5, .3], [.15, .9], [.85, .9]], weights: [1, .2, .2], shape: .02, freq: 34, aura: 0 },
    { sources: [[.15, .2], [.85, .8], [.5, .5]], weights: [1, .7, 0], shape: .6, freq: 22, aura: .3 },
    { sources: [[.8, .3], [.2, .75], [.5, -.1]], weights: [1, .3, .4], shape: .15, freq: 40, aura: .2 },
    { sources: [[.5, 1.05], [.1, .2], [.9, .2]], weights: [1, .4, .4], shape: .3, freq: 28, aura: .5 },
    { sources: [[.25, .6], [.75, .35], [.5, .9]], weights: [.9, .9, .2], shape: .8, freq: 20, aura: .2 },
    { sources: [[-.05, .5], [1.05, .5], [.5, .5]], weights: [.8, .8, .3], shape: .1, freq: 44, aura: .6 },
    { sources: [[.5, .55], [.2, .2], [.8, .85]], weights: [1, .3, .3], shape: .4, freq: 26, aura: 0 },
    { sources: [[.85, .85], [.15, .15], [.5, .5]], weights: [1, 1, 0], shape: .65, freq: 24, aura: .35 },
  ];

  const DRIFT = [0, 10, -8, 16, -12, 6, -16, 12, -4, 8];
  // drift that never pushes warm hues into the yellow/olive band
  const safeDrift = (h, d) => (h > 15 && h < 80 ? -Math.abs(d) : d);
  function mix(a, b, t) {
    const pa = Fluid.toHsl(a), pb = Fluid.toHsl(b);
    let dh = pb[0] - pa[0]; if (dh > 180) dh -= 360; if (dh < -180) dh += 360;
    return Fluid.fromHsl(pa[0] + dh * t, pa[1] + (pb[1] - pa[1]) * t, pa[2] + (pb[2] - pa[2]) * t);
  }

  const T = {
    sections: S,
    cover(key) {
      const s = S[key] || S.overview;
      return Fluid.sceneFromAccent(s.accent, Object.assign({}, BASE, COVER[key] || COVER.overview));
    },
    /** Text accent for story slide i: one base colour (the cover's, or the section's) with a small hue drift. */
    storyAccent(key, i, accent2) {
      const base = accent2 || (S[key] || S.replay).accent, [h, sat, l] = Fluid.toHsl(base);
      if (sat < .15) return base;
      return Fluid.fromHsl(h + safeDrift(h, DRIFT[i % DRIFT.length]), Math.max(.6, sat), Math.min(.72, Math.max(.6, l)));
    },
    /** Story scene i, built from exactly the same colour as storyAccent(), so text and light always match. */
    story(key, i, accent2) {
      return Fluid.sceneFromAccent(T.storyAccent(key, i, accent2), Object.assign({}, BASE, STORY[i % STORY.length]));
    },
    /** Detail hero: one clean colour from the cover drives both the light and the text (pass it as --accent too). */
    detail(colors, i) {
      const c = Fluid.cleanColors(colors);
      return Fluid.sceneFromAccent(c[0], Object.assign({}, BASE, COVER[['artists', 'albums', 'tracks'][(i || 0) % 3]], { aura: .55, glow: 1.1 }));
    },
    /** Glow colour for any accent: same hue family, a little lighter. */
    glow(accent) {
      const [h, sat, l] = Fluid.toHsl(accent);
      return sat < .15 ? '#e8e8ef' : Fluid.fromHsl(h + 6, Math.min(1, sat * 1.05), Math.min(.8, l + .12));
    },
    apply(key) {
      const s = S[key] || S.overview, [h, sat] = Fluid.toHsl(s.accent), r = document.documentElement.style;
      r.setProperty('--accent', s.accent);
      r.setProperty('--accent-soft', Fluid.fromHsl(h, sat, .78));
      r.setProperty('--accent-ink', Fluid.fromHsl(h, Math.min(1, sat), .12));
      r.setProperty('--accent-dim', s.accent + '33');
      // glow: a hue-shifted, lighter twin of the accent, used as a blurred layer behind big type
      r.setProperty('--accent-glow', T.glow(s.accent));
    },
  };
  global.ReplayTheme = T;
})(window);
