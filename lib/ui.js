'use strict';
/**
 * ui.js — utilitas keluaran (warna, tabel, prompt).
 */

let COLOR = process.stdout.isTTY && !process.env.NO_COLOR;

/** Matikan/nyalakan warna secara global. */
function setColor(on) {
  COLOR = !!on;
}

const wrap = (code) => (text) => (COLOR ? `\x1b[${code}m${text}\x1b[0m` : String(text));

const ui = {
  C: {
    reset: '\x1b[0m',
    dim: wrap(2),
    bold: wrap(1),
    green: wrap(32),
    red: wrap(31),
    yellow: wrap(33),
    cyan: wrap(36),
    magenta: wrap(35),
  },
  bold: wrap(1),
  dim: wrap(2),
  green: wrap(32),
  red: wrap(31),
  yellow: wrap(33),
  cyan: wrap(36),
};

// Helper pewarnaan (semua mengembalikan string)
ui.ok = (s) => ui.green(s);
ui.warn = (s) => ui.yellow(s);
ui.info = (s) => ui.cyan(s);
ui.bad = (s) => ui.red(s);
ui.setColor = setColor;
ui.colorEnabled = () => COLOR;

/** Cetak pesan kesalahan ke stderr (tidak mengembalikan string). */
ui.error = (s) => {
  process.stderr.write(ui.C.red(String(s)) + '\n');
};

/** Tabel sederhana dengan lebar kolom otomatis. */
ui.table = (rows, headers) => {
  const all = headers ? [headers, ...rows] : rows;
  const widths = [];
  for (const row of all) {
    row.forEach((cell, i) => {
      // abaikan escape ANSI saat menghitung lebar
      const len = String(cell).replace(/\x1b\[[0-9;]*m/g, '').length;
      widths[i] = Math.max(widths[i] || 0, len);
    });
  }
  const line = (row) => row.map((c, i) => {
    const plain = String(c).replace(/\x1b\[[0-9;]*m/g, '');
    return String(c) + ' '.repeat(Math.max(0, widths[i] - plain.length));
  }).join('  ');
  return all.map(line).join('\n');
};

module.exports = ui;
