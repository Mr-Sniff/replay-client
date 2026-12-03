/*
 * Fluid — a living, breathing ripple field rendered with WebGL.
 *
 *   const fluid = new Fluid(canvasElement, { scale: 0.4, blur: 10, grain: 0.45 }); // canvas: position fixed/absolute, full size
 *   (grain adds two animated full-resolution film-grain layers right after the canvas; grain: 0 disables them)
 *   fluid.setScene(Fluid.scenes.violet);           // morphs smoothly (~1.4s)
 *   fluid.setScene({ shape: 0.8, warp: 0.6 }, 2);  // partial scene + custom duration
 *   fluid.setScroll(0.35);                          // 0..1, nudges the field while scrolling
 *   fluid.pulse(1);                                 // brief swell, e.g. on tab change
 *
 * Scene keys (all interpolated):
 *   palette  [5 hex strings]  dark rim → bright core
 *   sources  [[x,y],[x,y],[x,y]]  ripple origins in 0..1 screen space (y down)
 *   weights  [w0,w1,w2]        how strongly each origin radiates (0 hides it)
 *   freq     number of bands    (12..50)
 *   speed    outward motion     (0..2)
 *   warp     liquid distortion  (0..1.2)
 *   shape    0 = concentric ripples, 1 = free-flowing blobs
 *   squash   vertical squash of rings (0.4..1.6)
 *   glow     overall brightness (0..1.5)
 *   reach    how far the light spreads from origins (0.3..1.5)
 *   aura     0 = light everywhere, 1 = light only around the screen edges with a calm dark centre
 *
 *   fluid.setFade(0..1)  dims the whole field (e.g. as the page body scrolls in)
 *   Fluid.sceneFromAccent('#ff6a5c', { aura: 1 })  clean single-accent palette, no muddy colours
 *   Fluid.cleanColors([...hex])  saturates/brightens sampled cover colours and drops grey or olive ones
 *
 * The field drifts on its own: origins wander, weights breathe, the liquid streams slowly.
 * Scene changes make the liquid surge in the direction the shapes travel, origins move on curved
 * arcs, and ring bands stay anchored so a change in ring count does not read as a zoom.
 * Honors prefers-reduced-motion (renders slowly instead of freezing).
 */
(function (global) {
  const VERT = `attribute vec2 a;void main(){gl_Position=vec4(a,0.,1.);}`;

  const FRAG = `
precision highp float;
uniform vec2 uRes;
uniform float uTime, uFreq, uSpeed, uWarp, uShape, uSquash, uGlow, uReach, uScroll, uPulse, uPhase, uStir, uAura, uFade;
uniform vec2 uFlow;
uniform vec2 uSrc[3];
uniform float uW[3];
uniform vec3 uC[5];

float hash(vec2 p){ p=fract(p*vec2(123.34,456.21)); p+=dot(p,p+45.32); return fract(p.x*p.y); }
float noise(vec2 p){
  vec2 i=floor(p), f=fract(p); vec2 u=f*f*f*(f*(f*6.-15.)+10.);
  return mix(mix(hash(i),hash(i+vec2(1,0)),u.x), mix(hash(i+vec2(0,1)),hash(i+vec2(1,1)),u.x), u.y);
}
float fbm(vec2 p){ float v=0., a=.5; for(int i=0;i<4;i++){ v+=a*noise(p); p=p*2.03+vec2(1.7,9.2); a*=.5; } return v; }

vec3 pal(float t){
  t=clamp(t,0.,1.);
  vec3 c=mix(uC[0],uC[1],smoothstep(0.,.28,t));
  c=mix(c,uC[2],smoothstep(.26,.52,t));
  c=mix(c,uC[3],smoothstep(.5,.76,t));
  c=mix(c,uC[4],smoothstep(.74,1.,t));
  return c;
}

void main(){
  vec2 uv=gl_FragCoord.xy/uRes; uv.y=1.-uv.y;
  float asp=uRes.x/uRes.y;
  vec2 p=vec2(uv.x*asp, uv.y);
  float t=uTime;

  // liquid domain warp, pushed by scrolling
  // the warp field is advected by uFlow, so on scene changes the liquid streams across the screen
  float wv=uWarp+uStir;
  vec2 fp=p*1.6+uFlow;
  vec2 q=p+wv*.35*vec2(fbm(fp+vec2(t*.05, uScroll*1.5)), fbm(fp+vec2(5.2,-t*.04+uScroll)))-wv*.17;
  q+= .04*wv*vec2(sin(t*.3+p.y*3.+uFlow.x*2.), cos(t*.27+p.x*3.+uFlow.y*2.));
  // second, slower swirl layer: gives the shapes their own motion instead of uniform scaling
  vec2 sw=vec2(fbm(p*.8-uFlow*.6+t*.02), fbm(p*.8+uFlow*.6+7.3-t*.02))-.5;
  q+= sw*(.18+.5*uStir);

  // field: height map that peaks at the ripple origins (rings) or flows freely (blobs)
  float fr=0.;
  for(int i=0;i<3;i++){
    vec2 s=uSrc[i]; s.x*=asp;
    vec2 dv=(q-s)*vec2(1.,uSquash);
    float d=length(dv);
    fr+= uW[i]*exp(-d*d/(uReach*uReach*.45));
  }
  fr=1.-exp(-fr*1.6);
  float fb=fbm(q*.95+vec2(t*.035,-t*.028)+uFlow*.8);
  fb=smoothstep(.2,.8,fb)*smoothstep(-.2,.9,fbm(q*.7-vec2(t*.02)+3.-uFlow*.5)+.25);
  float f=mix(fr,fb,uShape);

  // contour bands of the field = wobbly ripples / liquid stripes, drifting outward
  float breathe=.06*sin(t*.55)+.1*uPulse;
  float ph=f*uFreq + t*uSpeed*2.2 + uPhase;
  float band=pow(.5+.5*cos(ph),1.6);
  float bright=mix(.22,1.,band)*smoothstep(.0,.28,f);
  vec3 col=pal(clamp(f*1.05+breathe,0.,1.))*bright*uGlow*(1.+breathe);
  col+=pal(1.)*.55*smoothstep(.82,1.,f)*(1.-uShape);
  // soft vignette
  float vig=smoothstep(1.25,.25,length((uv-.5)*vec2(asp*.8,1.)));
  col*=mix(.55,1.,mix(vig,1.,uAura));
  // aura mode: light lives at the edges, the centre stays calm and dark for content
  vec2 eu=(uv-.5)*vec2(1.,1.15);
  float edge=smoothstep(.18,.62,max(abs(eu.x)*1.25,abs(eu.y))+.08*fbm(uv*3.+uFlow+t*.03));
  col*=mix(1.,.06+.94*edge,uAura);
  col*=1.-uFade*.9;
  gl_FragColor=vec4(col,1.);
}`;

  function hex(h) {
    const n = parseInt(h.replace('#', ''), 16);
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  const ease = (x) => (x < .5 ? 4 * x * x * x : 1 - Math.pow(-2 * x + 2, 3) / 2);
  const lerp = (a, b, k) => a + (b - a) * k;

  const DEFAULT = {
    palette: ['#1a1030', '#5b3fd6', '#8f9bff', '#a7c94a', '#f6c28b'],
    sources: [[.5, .32], [.2, .8], [.85, .7]],
    weights: [1, 0, 0],
    freq: 34, speed: .45, warp: .7, shape: 0, squash: 1.35, glow: 1, reach: .8,
  };

  function toInternal(s) {
    return {
      pal: s.palette.map(hex),
      src: s.sources.map((p) => p.slice()),
      w: s.weights.slice(),
      freq: s.freq, speed: s.speed, warp: s.warp, shape: s.shape,
      squash: s.squash, glow: s.glow, reach: s.reach, aura: s.aura || 0,
    };
  }

  class Fluid {
    constructor(canvas, opts = {}) {
      this.canvas = canvas;
      this.scale = opts.scale || .4;
      // soft focus like the printed recap posters; slight overscan hides blurred edges
      if (opts.blur !== 0) Object.assign(canvas.style, { filter: `blur(${opts.blur || 10}px) saturate(1.08)`, transform: 'scale(1.06)' });
      this.reduced = global.matchMedia && matchMedia('(prefers-reduced-motion: reduce)').matches;
      const gl = canvas.getContext('webgl', { antialias: false, premultipliedAlpha: false });
      this.gl = gl;
      this.cur = toInternal(Object.assign({}, DEFAULT, opts.scene || {}));
      this.from = null; this.to = null; this.t0 = 0; this.dur = 1.4;
      this.scroll = 0; this.scrollTarget = 0; this.pulseV = 0;
      this.flow = [0, 0]; this.flowDir = [1, 0]; this.stir = 0; this.phase = 0; this.lastNow = 0; this.arc = [0, 0, 0];
      this.lastFreq = this.cur.freq; this.fade = 0; this.fadeTarget = 0;
      if (opts.grain !== 0) this.addGrain(opts.grain == null ? .45 : opts.grain);
      this.start = performance.now();
      if (!gl) { canvas.style.background = 'radial-gradient(ellipse at 50% 30%, #8f9bff, #5b3fd6 35%, #141414 70%)'; return; }
      const sh = (type, src) => { const s = gl.createShader(type); gl.shaderSource(s, src); gl.compileShader(s);
        if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) console.error(gl.getShaderInfoLog(s)); return s; };
      const prog = gl.createProgram();
      gl.attachShader(prog, sh(gl.VERTEX_SHADER, VERT));
      gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, FRAG));
      gl.linkProgram(prog); gl.useProgram(prog);
      const buf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, buf);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
      const loc = gl.getAttribLocation(prog, 'a'); gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
      const U = (n) => gl.getUniformLocation(prog, n);
      this.u = { res: U('uRes'), time: U('uTime'), freq: U('uFreq'), speed: U('uSpeed'), warp: U('uWarp'),
        shape: U('uShape'), squash: U('uSquash'), glow: U('uGlow'), reach: U('uReach'), scroll: U('uScroll'),
        pulse: U('uPulse'), src: U('uSrc'), w: U('uW'), c: U('uC'), flow: U('uFlow'), stir: U('uStir'), phase: U('uPhase'),
        aura: U('uAura'), fade: U('uFade') };
      this.resize = this.resize.bind(this);
      addEventListener('resize', this.resize); this.resize();
      this.frame = this.frame.bind(this); requestAnimationFrame(this.frame);
    }

    resize() {
      const r = this.canvas.getBoundingClientRect();
      const w = Math.max(2, Math.round(r.width * this.scale)), h = Math.max(2, Math.round(r.height * this.scale));
      if (this.canvas.width !== w || this.canvas.height !== h) { this.canvas.width = w; this.canvas.height = h; }
      this.gl && this.gl.viewport(0, 0, w, h);
    }

    /** Morph to a (possibly partial) scene. */
    setScene(scene, duration) {
      const base = this.snapshot();
      const merged = Object.assign({}, base, scene || {});
      this.from = toInternal(base);
      this.to = toInternal(merged);
      this.target = merged;
      this.t0 = performance.now(); this.dur = duration || 1.4;
      // stream direction: from the old weighted centre toward the new one (random swirl if they coincide)
      const centre = (sc) => { let x = 0, y = 0, w = 0; sc.src.forEach((p, i) => { const k = sc.w[i] + .05; x += p[0] * k; y += p[1] * k; w += k; }); return [x / w, y / w]; };
      const c0 = centre(this.from), c1 = centre(this.to);
      let dx = c1[0] - c0[0], dy = c1[1] - c0[1], len = Math.hypot(dx, dy);
      if (len < .05) { const a = Math.random() * Math.PI * 2; dx = Math.cos(a); dy = Math.sin(a); len = 1; }
      this.flowDir = [dx / len, dy / len];
      // each origin travels on its own curved arc (alternating sides) instead of a straight slide
      this.arc = [0, 1, 2].map((i) => (i % 2 ? -1 : 1) * (.12 + Math.random() * .14));
    }
    setScroll(v) { this.scrollTarget = v; }
    /** 0 = full glow, 1 = nearly black. Use it to calm the field when the page body scrolls into view. */
    setFade(v) { this.fadeTarget = Math.max(0, Math.min(1, v)); }
    pulse(v = 1) { this.pulseV = Math.max(this.pulseV, v); }

    snapshot() {
      const c = this.cur, toHex = (a) => '#' + a.map((x) => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
      return { palette: c.pal.map(toHex), sources: c.src.map((p) => p.slice()), weights: c.w.slice(), freq: c.freq,
        speed: c.speed, warp: c.warp, shape: c.shape, squash: c.squash, glow: c.glow, reach: c.reach, aura: c.aura };
    }

    step(now) {
      if (!this.to) return;
      const k = Math.min(1, (now - this.t0) / (this.dur * 1000)), e = ease(k), a = this.from, b = this.to, c = this.cur;
      c.pal = a.pal.map((col, i) => col.map((x, j) => lerp(x, b.pal[i][j], e)));
      const bell = Math.sin(Math.PI * k);
      c.src = a.src.map((p, i) => {
        const dx = b.src[i][0] - p[0], dy = b.src[i][1] - p[1];
        // curved path, plus a guaranteed swing so even an origin that stays put dances out and back
        const fx = this.flowDir[0], fy = this.flowDir[1], sw = this.arc[i] * bell * 1.1;
        return [lerp(p[0], b.src[i][0], e) - dy * this.arc[i] * bell * 2 - fy * sw + fx * bell * .06 * (i - 1),
                lerp(p[1], b.src[i][1], e) + dx * this.arc[i] * bell * 2 + fx * sw + fy * bell * .06 * (i - 1)];
      });
      c.w = a.w.map((x, i) => lerp(x, b.w[i], e));
      for (const key of ['freq', 'speed', 'warp', 'shape', 'squash', 'glow', 'reach', 'aura']) c[key] = lerp(a[key], b[key], e);
      this.transition = bell;
      if (k >= 1) { this.to = null; this.transition = 0; }
    }

    addGrain(amount) {
      if (!document.getElementById('fluid-grain-style')) {
        const st = document.createElement('style'); st.id = 'fluid-grain-style';
        st.textContent = '@keyframes fluidGrain{0%{transform:translate(0,0)}20%{transform:translate(-7%,4%)}40%{transform:translate(5%,-6%)}60%{transform:translate(-4%,-3%)}80%{transform:translate(6%,5%)}100%{transform:translate(0,0)}}'
          + '.fluid-grain{position:fixed;inset:-20%;pointer-events:none;mix-blend-mode:overlay;animation:fluidGrain .9s steps(5) infinite;'
          + "background-image:url(\"data:image/svg+xml;utf8,<svg xmlns='http://www.w3.org/2000/svg' width='220' height='220'><filter id='n'><feTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/><feColorMatrix type='saturate' values='0'/><feComponentTransfer><feFuncA type='linear' slope='0' intercept='1'/></feComponentTransfer></filter><rect width='100%' height='100%' filter='url(%23n)'/></svg>\");}"
          + '.fluid-grain.fine{mix-blend-mode:soft-light;background-size:140px;animation-duration:1.3s;animation-direction:reverse}'
          + '@media (prefers-reduced-motion:reduce){.fluid-grain{animation:none}}';
        document.head.appendChild(st);
      }
      const z = getComputedStyle(this.canvas).zIndex;
      const mk = (cls, op) => { const d = document.createElement('div'); d.className = cls; d.style.opacity = op;
        if (z !== 'auto') d.style.zIndex = z; this.canvas.insertAdjacentElement('afterend', d); return d; };
      this.grainEls = [mk('fluid-grain', amount), mk('fluid-grain fine', amount * .8)];
    }

    frame(now) {
      requestAnimationFrame(this.frame);
      const gl = this.gl, u = this.u, c = this.cur;
      this.step(now);
      const dt = Math.min(.05, this.lastNow ? (now - this.lastNow) / 1000 : 0); this.lastNow = now;
      const scrollV = this.scrollTarget - this.scroll;
      this.scroll += scrollV * .06;
      this.pulseV *= .96;
      const t = (now - this.start) / 1000 * (this.reduced ? .25 : 1);
      // streaming: the liquid drifts all the time, and surges in the travel direction during a transition
      const tr = this.transition || 0, m = this.reduced ? .25 : 1;
      this.flow[0] += (this.flowDir[0] * (.025 + 1.8 * tr) + .012 * Math.sin(t * .07)) * dt * m;
      this.flow[1] += (this.flowDir[1] * (.025 + 1.8 * tr) + scrollV * 1.5 + .012 * Math.cos(t * .05)) * dt * m;
      this.stir += ((.7 * tr + Math.min(.3, Math.abs(scrollV) * 2) + .25 * this.pulseV) - this.stir) * .08;
      // keep ring bands anchored mid-field when their count changes, so changes read as motion, not zoom
      this.phase -= (c.freq - this.lastFreq) * .55; this.lastFreq = c.freq;
      // origins wander on slow, independent paths so the shape never sits still
      const src = [];
      c.src.forEach((p, i) => {
        const wx = .06 * Math.sin(t * .13 + i * 2.3) + .03 * Math.sin(t * .31 + i * 4.1);
        const wy = .05 * Math.cos(t * .11 + i * 1.9) + .025 * Math.cos(t * .27 + i * 3.7);
        src.push(p[0] + wx * m, p[1] + wy * m - this.scroll * .08);
      });
      const w = c.w.map((x, i) => x * (.86 + .14 * Math.sin(t * .4 + i * 2.1)));
      gl.uniform2f(u.res, this.canvas.width, this.canvas.height);
      gl.uniform1f(u.time, t);
      gl.uniform1f(u.freq, c.freq); gl.uniform1f(u.speed, c.speed); gl.uniform1f(u.warp, c.warp);
      gl.uniform1f(u.shape, c.shape + (1 - c.shape) * .55 * tr); gl.uniform1f(u.squash, c.squash); gl.uniform1f(u.glow, c.glow);
      gl.uniform1f(u.reach, c.reach); gl.uniform1f(u.scroll, this.scroll); gl.uniform1f(u.pulse, this.pulseV);
      gl.uniform2fv(u.src, new Float32Array(src));
      gl.uniform1fv(u.w, new Float32Array(w));
      this.fade += (this.fadeTarget - this.fade) * .07;
      gl.uniform1f(u.aura, c.aura || 0); gl.uniform1f(u.fade, this.fade);
      gl.uniform2f(u.flow, this.flow[0], this.flow[1]); gl.uniform1f(u.stir, this.stir); gl.uniform1f(u.phase, this.phase);
      gl.uniform3fv(u.c, new Float32Array(c.pal.flat()));
      gl.drawArrays(gl.TRIANGLES, 0, 3);
    }
  }

  // A few ready-made scenes in the 2026 recap palettes
  Fluid.scenes = {
    violet: { palette: ['#1a1030', '#5b3fd6', '#8f9bff', '#a7c94a', '#f6c28b'], sources: [[.5, .28], [.2, .8], [.85, .7]], weights: [1, 0, 0], freq: 34, speed: .45, warp: .7, shape: 0, squash: 1.35, glow: 1, reach: .8 },
    holo: { palette: ['#1c0d0d', '#ff6a5c', '#8f8cff', '#bdf3f0', '#7ef07a'], sources: [[.3, .4], [.75, .6], [.5, .9]], weights: [.8, .7, .3], freq: 22, speed: .25, warp: 1.1, shape: .7, squash: 1, glow: 1.05, reach: 1.1 },
    acid: { palette: ['#041004', '#1f6b2a', '#6ee87a', '#c9ffcf', '#ffffff'], sources: [[.5, 1.05], [.5, -.1], [.5, .5]], weights: [1, .8, 0], freq: 16, speed: .2, warp: .6, shape: .15, squash: 1.1, glow: .95, reach: 1.1 },
    dusk: { palette: ['#160a1f', '#a0306e', '#ff8a5c', '#ffd28a', '#fff3d6'], sources: [[.8, .2], [.15, .5], [.6, .9]], weights: [1, .5, .4], freq: 28, speed: .35, warp: .8, shape: .35, squash: 1.2, glow: 1, reach: .9 },
    ice: { palette: ['#06121c', '#1d4e89', '#3cc6c0', '#bdf3f0', '#f0f4ff'], sources: [[.2, .25], [.8, .75], [.5, .5]], weights: [.9, .9, 0], freq: 40, speed: .5, warp: .5, shape: .1, squash: 1.5, glow: 1, reach: .7 },
  };

  /** Build a scene from any colors (e.g. sampled from album art). */
  Fluid.sceneFromColors = function (colors, overrides) {
    const c = colors.slice(0, 4);
    while (c.length < 4) c.push(c[c.length - 1] || '#8f9bff');
    return Object.assign({}, Fluid.scenes.violet, { palette: ['#120c1c', c[0], c[1], c[2], c[3]] }, overrides || {});
  };

  // --- colour helpers -------------------------------------------------------------
  function toHsl(h) {
    let [r, g, b] = hex(h); const mx = Math.max(r, g, b), mn = Math.min(r, g, b); let hh = 0, ss = 0; const l = (mx + mn) / 2;
    if (mx !== mn) { const d = mx - mn; ss = l > .5 ? d / (2 - mx - mn) : d / (mx + mn);
      hh = mx === r ? (g - b) / d + (g < b ? 6 : 0) : mx === g ? (b - r) / d + 2 : (r - g) / d + 4; hh /= 6; }
    return [hh * 360, ss, l];
  }
  function fromHsl(h, s, l) {
    h = ((h % 360) + 360) % 360 / 360;
    const q = l < .5 ? l * (1 + s) : l + s - l * s, p = 2 * l - q;
    const f = (t) => { t = (t + 1) % 1; return t < 1 / 6 ? p + (q - p) * 6 * t : t < .5 ? q : t < 2 / 3 ? p + (q - p) * (2 / 3 - t) * 6 : p; };
    return '#' + [f(h + 1 / 3), f(h), f(h - 1 / 3)].map((x) => Math.round(Math.max(0, Math.min(1, x)) * 255).toString(16).padStart(2, '0')).join('');
  }
  Fluid.toHsl = toHsl; Fluid.fromHsl = fromHsl;

  /** Clean palette built around one accent: deep tint → accent → lighter → near-white glow, plus a neighbour hue. */
  Fluid.sceneFromAccent = function (accent, overrides) {
    const [h0, s] = toHsl(accent), neutral = s < .15, h = neutral ? 250 : h0, sat = neutral ? .08 : Math.min(.85, Math.max(.55, s));
    // warm hues (orange/yellow) only drift toward red: dimmed yellow reads as olive/mud
    const warm = h > 15 && h < 80, d1 = warm ? -10 : 14, d2 = warm ? -4 : -10;
    const pal = [fromHsl(h, sat * .6, .07), fromHsl(h, sat, .46), fromHsl(h + d1, sat, .62), fromHsl(h + d2, sat * .95, .78), fromHsl(h + (warm ? -2 : 6), .6, .92)];
    return Object.assign({}, Fluid.scenes.violet, { palette: pal }, overrides || {});
  };

  /** Make sampled cover colours usable: drop grey/olive/too-dark ones, then push saturation and lightness. */
  Fluid.cleanColors = function (colors, fallback) {
    const out = [];
    (colors || []).forEach((c) => {
      const [h, s, l] = toHsl(c);
      if (s < .22 || l < .12 || l > .95) return;            // greys, near-black, near-white
      if (h > 45 && h < 90 && s < .7) return;               // olive / khaki haze
      out.push(fromHsl(h, Math.min(1, Math.max(.6, s * 1.25)), Math.min(.72, Math.max(.5, l))));
    });
    if (!out.length) out.push(fallback || '#a59bff');
    while (out.length < 4) { const [h, s, l] = toHsl(out[out.length - 1]); out.push(fromHsl(h + 22, s, Math.min(.82, l + .1))); }
    return out.slice(0, 4);
  };

  global.Fluid = Fluid;
})(window);
