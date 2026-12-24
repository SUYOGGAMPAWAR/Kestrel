#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ASSETS = path.join(ROOT, 'assets');

// 16x16 blocky pixel-art Kestrel icon
// . = transparent, B = dark bg, E = border, W = ivory, S = ivory shadow, G = gold, D = dark gold, A = green spark
const GRID = [
  '..EEEEEEEEEEEE..',
  '.EBBBBBBBBBBBBE.',
  'EBBBBBBBBBBBBBBE',
  'EBBWWBBBBGGABBB.',
  'EBBWWBBBGGGBBBBE',
  'EBBWWBBGGGBBBBBE',
  'EBBWWBGGGBBBBBBE',
  'EBBWWBGGGBBBBBBE',
  'EBBWWBBGGGBBBBBE',
  'EBBWWBBBGGGBBBBE',
  'EBBWWBBBBGGDBBBE',
  'EBBWSBBBBBDDDBBE',
  'EBBBBBBBBBBBBBBE',
  'EBBBBBBBBBBBBBBE',
  '.EBBBBBBBBBBBBE.',
  '..EEEEEEEEEEEE..',
];
// Fix row 3 right edge to keep symmetric rounded border
GRID[3] = 'EBBWWBBBBGGABBBE';

const PALETTE = {
  '.': [0, 0, 0, 0],
  B: [20, 19, 17, 255],
  E: [61, 56, 49, 255],
  W: [244, 239, 230, 255],
  S: [201, 192, 175, 255],
  G: [245, 196, 105, 255],
  D: [201, 138, 50, 255],
  A: [127, 176, 105, 255],
};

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

function renderPng(size) {
  const raw = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y += 1) {
    const gy = Math.floor((y * 16) / size);
    const rowOff = y * (size * 4 + 1);
    raw[rowOff] = 0;
    for (let x = 0; x < size; x += 1) {
      const gx = Math.floor((x * 16) / size);
      const ch = GRID[gy][gx] || '.';
      const [r, g, b, a] = PALETTE[ch] || PALETTE['.'];
      const off = rowOff + 1 + x * 4;
      raw[off] = r;
      raw[off + 1] = g;
      raw[off + 2] = b;
      raw[off + 3] = a;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8;
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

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
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2); // ICO
  header.writeUInt16LE(1, 4); // 1 image
  header[6] = size >= 256 ? 0 : size;
  header[7] = size >= 256 ? 0 : size;
  header[8] = 0;
  header[9] = 0;
  header.writeUInt16LE(1, 10);
  header.writeUInt16LE(32, 12);
  header.writeUInt32LE(pngBuf.length, 14);
  header.writeUInt32LE(22, 18);
  return Buffer.concat([header, pngBuf]);
}

fs.writeFileSync(path.join(ASSETS, 'kestrel-192.png'), renderPng(192));
fs.writeFileSync(path.join(ASSETS, 'kestrel-512.png'), renderPng(512));
fs.writeFileSync(path.join(ASSETS, 'kestrel.ico'), renderIco(renderPng(256), 256));
console.log('Generated blocky pixel-art kestrel-192.png, kestrel-512.png, and kestrel.ico');
