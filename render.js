'use strict';
/**
 * render.js — render gambar captcha ke terminal (ANSI truecolor / ASCII).
 *
 * Pengganti render-image.py: tanpa Python, tanpa Pillow, tanpa dependency.
 * Memakai decoder PNG murni JS (png.js).
 */

const fs = require('fs');
const { decodePng, crop, resize } = require('./png');

const UPPER = '▀'; // satu karakter = 2 piksel vertikal
const RESET = '\x1b[0m';
const RAMP = ' .:-=+*#%@';

const supportsColor = () => {
  if (process.env.NO_COLOR) return false;
  if (process.env.FORCE_COLOR) return true;
  return !!process.stdout.isTTY;
};

function fg(r, g, b) { return `\x1b[38;2;${r};${g};${b}m`; }
function bg(r, g, b) { return `\x1b[48;2;${r};${g};${b}m`; }

function luminance(r, g, b) {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

/**
 * Render gambar ke string.
 * @param {{width:number,height:number,data:Buffer}} img
 * @param {{width?:number, color?:boolean}} opts
 */
function render(img, { width = 78, color = supportsColor() } = {}) {
  let im = img;
  if (im.width > width) {
    const ratio = width / im.width;
    im = resize(im, width, Math.max(1, Math.round(im.height * ratio)));
  }
  // tinggi dibulatkan ke kelipatan 2 (satu karakter = 2 piksel)
  if (im.height % 2) im = crop(im, 0, 0, im.width, im.height - 1);

  const lines = [];
  for (let y = 0; y < im.height; y += 2) {
    let line = '';
    for (let x = 0; x < im.width; x++) {
      const i1 = (y * im.width + x) * 4;
      const i2 = ((y + 1) * im.width + x) * 4;
      if (color) {
        line += fg(im.data[i1], im.data[i1 + 1], im.data[i1 + 2])
          + bg(im.data[i2], im.data[i2 + 1], im.data[i2 + 2]) + UPPER;
      } else {
        const lum = (luminance(im.data[i1], im.data[i1 + 1], im.data[i1 + 2])
          + luminance(im.data[i2], im.data[i2 + 1], im.data[i2 + 2])) / 2;
        line += RAMP[Math.min(RAMP.length - 1, Math.floor((255 - lum) / 255 * (RAMP.length - 1)))];
      }
    }
    lines.push(color ? line + RESET : line);
  }
  return lines.join('\n');
}

/**
 * Render grid NxM dengan label nomor di kiri-atas tiap sel.
 */
/** Lebar terminal (kolom), fallback 100. */
function termWidth() {
  return process.stdout.columns || 100;
}

function renderNumberedGrid(img, rows, cols, { cellWidth = null, color = supportsColor() } = {}) {
  // hitung lebar sel: (lebar terminal - label - jarak) / jumlah kolom
  const tw = termWidth();
  const labelW = 5;           // "[16] "
  const gap = 1;
  const auto = Math.floor((tw - cols * (labelW + gap)) / cols);
  const useW = Math.max(8, Math.min(cellWidth || auto, 40));

  const cw = img.width / cols;
  const chh = img.height / rows;
  const out = [];
  let n = 1;

  for (let r = 0; r < rows; r++) {
    const blocks = [];
    for (let c = 0; c < cols; c++) {
      const cell = crop(img, Math.round(c * cw), Math.round(r * chh),
        Math.round(cw), Math.round(chh));
      const txt = render(cell, { width: useW, color }).split('\n');
      if (txt.length) txt[0] = `[${n}] ` + txt[0];
      blocks.push(txt);
      n++;
    }
    const height = Math.max(...blocks.map((b) => b.length));
    for (let i = 0; i < height; i++) {
      out.push(blocks.map((b) => (i < b.length ? b[i] : '')).join(' '));
    }
    out.push('');
  }
  return out.join('\n');
}

/** Baca file PNG lalu render. */
function showFile(file, { rows = 0, cols = 0, color = supportsColor(), width = 78 } = {}) {
  const img = decodePng(fs.readFileSync(file));
  if (rows > 0 && cols > 0) return renderNumberedGrid(img, rows, cols, { color });
  return render(img, { width, color });
}

/** Simpan base64 PNG ke file sementara. */
function savePng(b64, name, dir = require('os').tmpdir()) {
  const file = require('path').join(dir, `ct-${name}-${Date.now()}.png`);
  fs.writeFileSync(file, Buffer.from(b64, 'base64'));
  return file;
}

module.exports = { render, renderNumberedGrid, showFile, savePng, supportsColor, decodePng, crop, resize };
