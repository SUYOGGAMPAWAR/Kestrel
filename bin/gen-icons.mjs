#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = path.join(ROOT, 'assets');

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) {
    c ^= buf[i];
    for (let k = 0; k < 8; k += 1) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const t = Buffer.from(type, 'ascii');
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crcBuf]);
}

function pointInRoundedRect(x, y, rx, ry, rw, rh, rad) {
  const cx = Math.max(rx + rad, Math.min(x, rx + rw - rad));
  const cy = Math.max(ry + rad, Math.min(y, ry + rh - rad));
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= rad * rad;
}

function pointInPoly(x, y, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const [xi, yi] = pts[i];
    const [xj, yj] = pts[j];
    const intersect = yi > y !== yj > y && x < ((xj - xi) * (y - yi)) / (yj - yi) + xi;
    if (intersect) inside = !inside;
  }
  return inside;
}

const WING_POLY = [
  [56, 63],
  [82, 34],
  [95, 34],
  [68, 64],
  [95, 94],
  [81, 94],
];

function samplePixel(nx, ny) {
  // Coordinates in 128x128 space
  const x = nx * 128;
  const y = ny * 128;
  if (!pointInRoundedRect(x, y, 6, 6, 116, 116, 26)) return [0, 0, 0, 0];

  const isBorder = !pointInRoundedRect(x, y, 8.5, 8.5, 111, 111, 23.5);
  if (isBorder) return [47, 47, 52, 255];

  if (pointInRoundedRect(x, y, 38, 34, 13, 60, 3)) return [228, 225, 218, 255];
  if (pointInPoly(x, y, WING_POLY)) return [158, 151, 139, 255];

  const t = Math.max(0, Math.min(1, (y - 8) / 112));
  return [
    Math.round(34 + (19 - 34) * t),
    Math.round(34 + (19 - 34) * t),
    Math.round(37 + (21 - 37) * t),
    255,
  ];
}

function renderPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  const sub = 2;
  for (let y = 0; y < size; y += 1) {
    const rowOff = y * (size * 4 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < size; x += 1) {
      let r = 0, g = 0, b = 0, a = 0;
      for (let sy = 0; sy < sub; sy += 1) {
        for (let sx = 0; sx < sub; sx += 1) {
          const [sr, sg, sb, sa] = samplePixel((x + (sx + 0.5) / sub) / size, (y + (sy + 0.5) / sub) / size);
          r += sr; g += sg; b += sb; a += sa;
        }
      }
      const n = sub * sub;
      const off = rowOff + 1 + x * 4;
      raw[off] = Math.round(r / n);
      raw[off + 1] = Math.round(g / n);
      raw[off + 2] = Math.round(b / n);
      raw[off + 3] = Math.round(a / n);
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function renderIco(pngBuf, size = 256) {
  const header = Buffer.alloc(22);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(1, 4);
  header[6] = size >= 256 ? 0 : size;
  header[7] = size >= 256 ? 0 : size;
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(pngBuf.length, 14);
  header.writeUInt32LE(22, 18);
  return Buffer.concat([header, pngBuf]);
}

fs.writeFileSync(path.join(ASSETS, 'kestrel-192.png'), renderPng(192));
fs.writeFileSync(path.join(ASSETS, 'kestrel-512.png'), renderPng(512));
fs.writeFileSync(path.join(ASSETS, 'kestrel.ico'), renderIco(renderPng(256), 256));
console.log('Generated lowkey kestrel-192.png, kestrel-512.png, and kestrel.ico');
