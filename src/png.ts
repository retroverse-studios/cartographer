// Pure-Node PNG writer for saving RGBA frames and keyframe contact sheets
// without adding external image dependencies.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf: Uint8Array): number {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Uint8Array): Buffer {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, 4, 'ascii');
  Buffer.from(data.buffer, data.byteOffset, data.byteLength).copy(out, 8);
  const crc = crc32(out.subarray(4, 8 + data.length));
  out.writeUInt32BE(crc, 8 + data.length);
  return out;
}

/** Encodes a 6502.ts 0xAABBGGRR Uint32Array frame into PNG bytes (optionally scaled horizontally 2x for 2600 aspect). */
export function encodePng(width: number, height: number, pixels: Uint32Array, scaleX = 2): Buffer {
  const outW = width * scaleX;
  const stride = 1 + outW * 4;
  const raw = Buffer.alloc(stride * height);

  for (let y = 0; y < height; y++) {
    const rowStart = y * stride;
    raw[rowStart] = 0; // filter type: None
    let dst = rowStart + 1;
    const srcRow = y * width;
    for (let x = 0; x < width; x++) {
      const p = pixels[srcRow + x];
      const r = p & 0xff;
      const g = (p >>> 8) & 0xff;
      const b = (p >>> 16) & 0xff;
      for (let s = 0; s < scaleX; s++) {
        raw[dst++] = r;
        raw[dst++] = g;
        raw[dst++] = b;
        raw[dst++] = 255;
      }
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(outW, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const idat = zlib.deflateSync(raw, { level: 6 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

export function writePng(filePath: string, width: number, height: number, pixels: Uint32Array, scaleX = 2): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, encodePng(width, height, pixels, scaleX));
}

export interface SheetTile {
  width: number;
  height: number;
  pixels: Uint32Array;
}

/** Arranges up to N captured frames into a grid contact sheet PNG. */
export function writeContactSheet(filePath: string, tiles: SheetTile[], cols = 4, pad = 4): void {
  if (tiles.length === 0) return;
  const tw = tiles[0].width;
  const th = tiles[0].height;
  const actualCols = Math.min(cols, tiles.length);
  const rows = Math.ceil(tiles.length / actualCols);
  const outW = actualCols * tw + (actualCols + 1) * pad;
  const outH = rows * th + (rows + 1) * pad;
  const canvas = new Uint32Array(outW * outH);
  // Dark slate border background (0xAABBGGRR)
  canvas.fill(0xff222222);

  for (let idx = 0; idx < tiles.length; idx++) {
    const col = idx % actualCols;
    const row = Math.floor(idx / actualCols);
    const ox = pad + col * (tw + pad);
    const oy = pad + row * (th + pad);
    const t = tiles[idx];
    for (let y = 0; y < Math.min(th, t.height); y++) {
      const dst = (oy + y) * outW + ox;
      const src = y * t.width;
      for (let x = 0; x < Math.min(tw, t.width); x++) {
        canvas[dst + x] = t.pixels[src + x];
      }
    }
  }

  writePng(filePath, outW, outH, canvas, 2);
}
