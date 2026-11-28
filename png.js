'use strict';
/**
 * png.js — decoder PNG minimal, tanpa dependensi (hanya `zlib` bawaan Node).
 *
 * Cukup untuk screenshot Chrome DevTools (8-bit, non-interlaced):
 *   colorType 0 (grayscale), 2 (RGB), 4 (gray+alpha), 6 (RGBA), 3 (palette)
 *
 * Tujuan: menghapus ketergantungan Python/Pillow agar ctsolver bisa menjadi
 * satu binary mandiri.
 */

const zlib = require('zlib');

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

/**
 * @param {Buffer} buf isi file PNG
 * @returns {{width:number,height:number,data:Buffer}} data RGBA (4 byte/piksel)
 */
function decodePng(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(SIG)) {
    throw new Error('bukan berkas PNG');
  }

  let pos = 8;
  let hdr = null;
  const idat = [];
  let palette = null;

  while (pos + 8 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);

    if (type === 'IHDR') {
      hdr = {
        width: data.readUInt32BE(0),
        height: data.readUInt32BE(4),
        bitDepth: data[8],
        colorType: data[9],
        interlace: data[12],
      };
    } else if (type === 'IDAT') {
      idat.push(Buffer.from(data));
    } else if (type === 'PLTE') {
      palette = Buffer.from(data);
    } else if (type === 'IEND') {
      break;
    }
    pos += 12 + len; // len + type(4) + data + crc(4)
  }

  if (!hdr) throw new Error('PNG tanpa IHDR');
  if (hdr.bitDepth !== 8) throw new Error(`bitDepth ${hdr.bitDepth} belum didukung`);
  if (hdr.interlace !== 0) throw new Error('PNG interlaced belum didukung');

  const CHANNELS = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const ch = CHANNELS[hdr.colorType];
  if (!ch) throw new Error(`colorType ${hdr.colorType} tidak didukung`);

  const raw = zlib.inflateSync(Buffer.concat(idat));
  const { width, height } = hdr;
  const stride = width * ch;
  const out = Buffer.alloc(width * height * 4);

  let prev = Buffer.alloc(stride);
  let cur = Buffer.alloc(stride);
  let rp = 0;

  for (let y = 0; y < height; y++) {
    const filter = raw[rp++];
    raw.copy(cur, 0, rp, rp + stride);
    rp += stride;

    unfilter(filter, cur, prev, ch);

    // konversi baris -> RGBA
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4;
      if (hdr.colorType === 6) {
        out[o] = cur[x * 4];
        out[o + 1] = cur[x * 4 + 1];
        out[o + 2] = cur[x * 4 + 2];
        out[o + 3] = cur[x * 4 + 3];
      } else if (hdr.colorType === 2) {
        out[o] = cur[x * 3];
        out[o + 1] = cur[x * 3 + 1];
        out[o + 2] = cur[x * 3 + 2];
        out[o + 3] = 255;
      } else if (hdr.colorType === 0) {
        const g = cur[x];
        out[o] = out[o + 1] = out[o + 2] = g;
        out[o + 3] = 255;
      } else if (hdr.colorType === 4) {
        const g = cur[x * 2];
        out[o] = out[o + 1] = out[o + 2] = g;
        out[o + 3] = cur[x * 2 + 1];
      } else if (hdr.colorType === 3) {
        const i = cur[x] * 3;
        out[o] = palette ? palette[i] : 0;
        out[o + 1] = palette ? palette[i + 1] : 0;
        out[o + 2] = palette ? palette[i + 2] : 0;
        out[o + 3] = 255;
      }
    }

    const t = prev;
    prev = cur;
    cur = t;
  }

  return { width, height, data: out };
}

/** Filter PNG (spesifikasi 9.2). */
function unfilter(type, cur, prev, bpp) {
  const n = cur.length;
  switch (type) {
    case 0:
      return;
    case 1:
      for (let i = bpp; i < n; i++) cur[i] = (cur[i] + cur[i - bpp]) & 0xff;
      return;
    case 2:
      for (let i = 0; i < n; i++) cur[i] = (cur[i] + prev[i]) & 0xff;
      return;
    case 3:
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        cur[i] = (cur[i] + ((a + prev[i]) >> 1)) & 0xff;
      }
      return;
    case 4:
      for (let i = 0; i < n; i++) {
        const a = i >= bpp ? cur[i - bpp] : 0;
        const b = prev[i];
        const c = i >= bpp ? prev[i - bpp] : 0;
        cur[i] = (cur[i] + paeth(a, b, c)) & 0xff;
      }
      return;
    default:
      throw new Error(`filter PNG ${type} tidak dikenal`);
  }
}

function paeth(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/** Potong area gambar; koordinat dijepit ke batas gambar. */
function crop(img, x, y, w, h) {
  const x0 = Math.max(0, Math.floor(x));
  const y0 = Math.max(0, Math.floor(y));
  const x1 = Math.min(img.width, Math.floor(x + w));
  const y1 = Math.min(img.height, Math.floor(y + h));
  const cw = Math.max(1, x1 - x0);
  const chh = Math.max(1, y1 - y0);
  const out = Buffer.alloc(cw * chh * 4);
  for (let row = 0; row < chh; row++) {
    const src = ((y0 + row) * img.width + x0) * 4;
    img.data.copy(out, row * cw * 4, src, src + cw * 4);
  }
  return { width: cw, height: chh, data: out };
}

/** Skala turun dengan box filter (rata-rata). */
function resize(img, dw, dh) {
  if (dw === img.width && dh === img.height) return img;
  dw = Math.max(1, Math.round(dw));
  dh = Math.max(1, Math.round(dh));
  const out = Buffer.alloc(dw * dh * 4);
  const sx = img.width / dw;
  const sy = img.height / dh;

  for (let y = 0; y < dh; y++) {
    const y0 = Math.floor(y * sy);
    const y1 = Math.max(y0 + 1, Math.floor((y + 1) * sy));
    for (let x = 0; x < dw; x++) {
      const x0 = Math.floor(x * sx);
      const x1 = Math.max(x0 + 1, Math.floor((x + 1) * sx));
      let r = 0, g = 0, b = 0, a = 0, n = 0;
      for (let yy = y0; yy < y1 && yy < img.height; yy++) {
        for (let xx = x0; xx < x1 && xx < img.width; xx++) {
          const i = (yy * img.width + xx) * 4;
          r += img.data[i]; g += img.data[i + 1]; b += img.data[i + 2]; a += img.data[i + 3];
          n++;
        }
      }
      const o = (y * dw + x) * 4;
      out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = a / n;
    }
  }
  return { width: dw, height: dh, data: out };
}

module.exports = { decodePng, crop, resize, paeth };
