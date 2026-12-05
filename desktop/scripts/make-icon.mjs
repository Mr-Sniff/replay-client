/**
 * Generates desktop/build/icon.png (512×512) without any dependency.
 *
 * electron-builder needs a PNG of at least 256×256 for the Linux AppImage and to derive the
 * Windows .ico. The mark is the favicon from ../app/public/favicon.svg (dark rounded square,
 * lavender ring with an open lower-left quadrant, arrow corner and centre dot), rasterised with
 * 3×3 supersampling so the edges are clean.
 *
 * Runs from `npm install` (postinstall), `npm run icon`, and before every `dist:*` build. Safe to
 * run repeatedly.
 */

import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { deflateSync } from 'node:zlib';
import process from 'node:process';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const OUT_DIR = path.resolve(HERE, '../build');
const OUT_FILE = path.join(OUT_DIR, 'icon.png');
const SIZE = 512;

/* Colours from the app (app/src/app.css, app/public/favicon.svg). */
const BG = [0x0b, 0x0b, 0x0d];
const ACCENT = [0xa5, 0x9b, 0xff];

/* Favicon geometry, in its 32×32 coordinate space. */
const BASE = 32;
const ROUND_RADIUS = 8;
const RING_RADIUS = 9.5;
const RING_WIDTH = 2.6;
const ARROW_POINTS = [
  [6.7, 12.5],
  [6.7, 17.7],
  [11.9, 17.7],
];
const ARROW_WIDTH = 2.6;
const DOT_RADIUS = 2.4;

/* The ring is open from the lower-left (≈169.6°) around to the top (270°) in screen angles. */
const GAP_START = 169.6;
const GAP_END = 270;

const SAMPLES = 3;
const S = SIZE / BASE;

function angleDeg(dy, dx) {
  let deg = (Math.atan2(dy, dx) * 180) / Math.PI;
  if (deg < 0) deg += 360;
  return deg;
}

function inRoundedRect(x, y) {
  const r = ROUND_RADIUS * S;
  const inset = r;
  const max = SIZE - r;
  const cx = Math.min(Math.max(x, inset), max);
  const cy = Math.min(Math.max(y, inset), max);
  return (x - cx) ** 2 + (y - cy) ** 2 <= r * r;
}

/** Distance from a point to a line segment, in pixels. */
function distToSegment(px, py, ax, ay, bx, by) {
  const abx = bx - ax;
  const aby = by - ay;
  const apx = px - ax;
  const apy = py - ay;
  const len2 = abx * abx + aby * aby;
  const t = len2 === 0 ? 0 : Math.min(1, Math.max(0, (apx * abx + apy * aby) / len2));
  return Math.hypot(px - (ax + abx * t), py - (ay + aby * t));
}

const ringOuter = (RING_RADIUS + RING_WIDTH / 2) * S;
const ringInner = (RING_RADIUS - RING_WIDTH / 2) * S;
const arrowHalf = (ARROW_WIDTH / 2) * S;
const dotRadius = DOT_RADIUS * S;
const centre = (BASE / 2) * S;

function isAccent(x, y) {
  // Centre dot.
  if ((x - centre) ** 2 + (y - centre) ** 2 <= dotRadius * dotRadius) return true;

  // Arrow corner (two round-capped segments).
  for (let i = 0; i < ARROW_POINTS.length - 1; i++) {
    const [ax, ay] = ARROW_POINTS[i];
    const [bx, by] = ARROW_POINTS[i + 1];
    if (distToSegment(x, y, ax * S, ay * S, bx * S, by * S) <= arrowHalf) return true;
  }

  // Ring with the gap.
  const dx = x - centre;
  const dy = y - centre;
  const dist = Math.hypot(dx, dy);
  if (dist < ringInner || dist > ringOuter) return false;
  const deg = angleDeg(dy, dx);
  return !(deg > GAP_START && deg < GAP_END);
}

function render() {
  const rgba = Buffer.alloc(SIZE * SIZE * 4);
  const step = 1 / SAMPLES;

  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      let hits = 0;
      let red = 0;
      let green = 0;
      let blue = 0;

      for (let sy = 0; sy < SAMPLES; sy++) {
        for (let sx = 0; sx < SAMPLES; sx++) {
          const px = x + (sx + 0.5) * step;
          const py = y + (sy + 0.5) * step;
          if (!inRoundedRect(px, py)) continue;
          hits++;
          const colour = isAccent(px, py) ? ACCENT : BG;
          red += colour[0];
          green += colour[1];
          blue += colour[2];
        }
      }

      const offset = (y * SIZE + x) * 4;
      if (!hits) continue; // transparent outside the rounded square
      rgba[offset] = Math.round(red / hits);
      rgba[offset + 1] = Math.round(green / hits);
      rgba[offset + 2] = Math.round(blue / hits);
      rgba[offset + 3] = Math.round((255 * hits) / (SAMPLES * SAMPLES));
    }
  }

  return rgba;
}

/* ---------- minimal PNG writer ---------- */

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = CRC_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const typeBuf = Buffer.from(type, 'latin1');
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([length, typeBuf, data, crc]);
}

function encodePng(rgba) {
  const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // colour type: RGBA
  ihdr[10] = 0; // compression
  ihdr[11] = 0; // filter
  ihdr[12] = 0; // interlace

  const stride = SIZE * 4;
  const raw = Buffer.alloc((stride + 1) * SIZE);
  for (let y = 0; y < SIZE; y++) {
    raw[y * (stride + 1)] = 0; // filter: none
    rgba.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride);
  }

  return Buffer.concat([
    signature,
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

mkdirSync(OUT_DIR, { recursive: true });
writeFileSync(OUT_FILE, encodePng(render()), { mode: 0o644 });
process.stdout.write(`Wrote ${OUT_FILE} (${SIZE}×${SIZE} PNG)\n`);
