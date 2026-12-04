#!/usr/bin/env node
/**
 * make-icons.mjs — regenerate the Account Pool extension icons
 * (icon16.png / icon48.png / icon128.png) with zero dependencies.
 *
 * Pure Node: hand-rolled PNG encoder (CRC32 + zlib.deflateSync) and a
 * tiny SDF rasterizer, supersampled 4x for anti-aliased edges.
 *
 * Design: dark rounded square; three overlapping circles in the middle
 * (a "pool" of accounts) in sky / indigo / emerald.
 *
 * Usage: node extension/make-icons.mjs
 */
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

/* ---------------- CRC32 ---------------- */
const CRC_TABLE = (() => {
  const t = new Int32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c;
  }
  return t;
})();
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

/* ---------------- PNG encoder (RGBA8) ---------------- */
function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body), 0);
  return Buffer.concat([len, body, crc]);
}
function encodePNG(width, height, rgba) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type RGBA
  const raw = Buffer.alloc(height * (1 + width * 4));
  for (let y = 0; y < height; y++) {
    raw[y * (1 + width * 4)] = 0; // filter: none
    rgba.copy(raw, y * (1 + width * 4) + 1, y * width * 4, (y + 1) * width * 4);
  }
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/* ---------------- Rasterizer (supersampled SDF) ---------------- */
const SS = 4; // supersampling factor
function render(size) {
  const W = size * SS;
  const px = new Float32Array(W * W * 4); // premultiplied-ish float RGBA
  const set = (i, r, g, b, a) => {
    // source-over composite
    const ia = 1 - a;
    px[i] = r * a + px[i] * ia;
    px[i + 1] = g * a + px[i + 1] * ia;
    px[i + 2] = b * a + px[i + 2] * ia;
    px[i + 3] = a + px[i + 3] * ia;
  };
  const smooth = (d) => Math.min(1, Math.max(0, 0.5 - d)); // d in px units (supersampled)

  const bg = [15 / 255, 22 / 255, 32 / 255]; // #0f1620
  const ring = [56 / 255, 189 / 255, 248 / 255]; // sky
  const c1 = [56 / 255, 189 / 255, 248 / 255]; // #38bdf8
  const c2 = [129 / 255, 140 / 255, 248 / 255]; // #818cf8
  const c3 = [52 / 255, 211 / 255, 153 / 255]; // #34d399

  const R = W * 0.235; // glyph circle radius
  const centers = [
    [W * 0.5, W * 0.385],
    [W * 0.392, W * 0.575],
    [W * 0.608, W * 0.575],
  ];
  const colors = [c1, c2, c3];

  for (let y = 0; y < W; y++) {
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      // rounded-rect SDF for the tile
      const rad = W * 0.22;
      const cx = Math.abs(x - W / 2) - (W / 2 - rad);
      const cy = Math.abs(y - W / 2) - (W / 2 - rad);
      const dRect = Math.hypot(Math.max(cx, 0), Math.max(cy, 0)) + Math.min(Math.max(cx, cy), 0) - rad;
      const aBg = smooth(dRect);
      if (aBg > 0) set(i, bg[0], bg[1], bg[2], aBg);
      if (aBg <= 0) continue;
      // subtle outer ring
      const dRing = Math.abs(Math.hypot(x - W / 2, y - W / 2) - W * 0.335);
      const aRing = smooth(dRing - W * 0.012) * 0.55;
      if (aRing > 0) set(i, ring[0], ring[1], ring[2], aRing);
      // three pool circles
      for (let k = 0; k < 3; k++) {
        const d = Math.hypot(x - centers[k][0], y - centers[k][1]) - R;
        const a = smooth(d) * 0.88;
        if (a > 0) set(i, colors[k][0], colors[k][1], colors[k][2], a);
      }
      // bright core where all three meet
      const dCore = Math.hypot(x - W / 2, y - W * 0.512) - W * 0.055;
      const aCore = smooth(dCore);
      if (aCore > 0) set(i, 1, 1, 1, aCore * 0.9);
    }
  }
  // downsample SS x SS box filter
  const out = Buffer.alloc(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let dy = 0; dy < SS; dy++) {
        for (let dx = 0; dx < SS; dx++) {
          const j = ((y * SS + dy) * W + (x * SS + dx)) * 4;
          r += px[j]; g += px[j + 1]; b += px[j + 2]; a += px[j + 3];
        }
      }
      const n = SS * SS, o = (y * size + x) * 4;
      out[o] = Math.round((r / n) * 255);
      out[o + 1] = Math.round((g / n) * 255);
      out[o + 2] = Math.round((b / n) * 255);
      out[o + 3] = Math.round((a / n) * 255);
    }
  }
  return encodePNG(size, size, out);
}

const here = dirname(fileURLToPath(import.meta.url));
const outDir = join(here, 'icons');
mkdirSync(outDir, { recursive: true });
for (const size of [16, 48, 128]) {
  const file = join(outDir, `icon${size}.png`);
  writeFileSync(file, render(size));
  console.log(`wrote ${file}`);
}
