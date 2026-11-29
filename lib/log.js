'use strict';
/**
 * log.js — pencatatan aktivitas ctsolver (terminal + berkas).
 *
 * Semua yang terjadi di web UI maupun mesin tugas ditulis ke satu berkas
 * harian di direktori data ctsolver, mis.
 *   ~/.ctsolver/logs/ctsolver-2026-11-29.log
 *
 * Format baris:
 *   [2026-11-29T14:50:03.123Z] INFO  task  terima tugas {"taskId":"...","type":"v2"}
 *
 * Terminal menerima baris yang sama (dengan waktu lokal yang lebih ringkas),
 * sehingga apa yang terlihat di layar identik dengan isi berkas.
 */

const fs = require('fs');
const path = require('path');
const paths = require('./paths');

const LEVELS = { debug: 10, info: 20, warn: 30, error: 40 };

let _file = null;
let _echo = true;
let _min = LEVELS.info;
let _stream = null;

/** Nama berkas harian. */
function dailyFile(d = new Date()) {
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  const dir = path.join(paths.DATA_DIR, 'logs');
  return path.join(dir, `ctsolver-${yyyy}-${mm}-${dd}.log`);
}

/**
 * Siapkan logger.
 * @param {{file?:string, echo?:boolean, level?:string}} [o]
 * @returns {{file:string, close:Function, debug:Function, info:Function,
 *            warn:Function, error:Function, child:Function}}
 */
function createLogger({ file, echo = true, level } = {}) {
  _file = file || dailyFile();
  _echo = echo !== false;
  _min = LEVELS[level] || LEVELS.info;

  try {
    fs.mkdirSync(path.dirname(_file), { recursive: true, mode: 0o700 });
    _stream = fs.createWriteStream(_file, { flags: 'a', mode: 0o600 });
  } catch {
    _stream = null;
  }

  const line = (lvl, cat, msg, data) => {
    if (LEVELS[lvl] < _min) return;
    const ts = new Date().toISOString();
    let extra = '';
    if (data !== undefined) {
      try { extra = ' ' + JSON.stringify(data); } catch { extra = ' [data tidak dapat diserialisasi]'; }
    }
    const text = `[${ts}] ${lvl.toUpperCase().padEnd(5)} ${String(cat).padEnd(6)} ${msg}${extra}`;
    try { if (_stream) _stream.write(text + '\n'); } catch { /* abaikan */ }

    if (_echo) {
      const t = new Date();
      const hh = String(t.getHours()).padStart(2, '0');
      const mi = String(t.getMinutes()).padStart(2, '0');
      const ss = String(t.getSeconds()).padStart(2, '0');
      const color = lvl === 'error' ? '\x1b[31m' : lvl === 'warn' ? '\x1b[33m' : '\x1b[2m';
      process.stdout.write(`${color}${hh}:${mi}:${ss} ${lvl.padEnd(5)} ${String(cat).padEnd(6)}\x1b[0m ${msg}${extra}\n`);
    }
  };

  const api = {
    file: _file,
    debug: (c, m, d) => line('debug', c, m, d),
    info: (c, m, d) => line('info', c, m, d),
    warn: (c, m, d) => line('warn', c, m, d),
    error: (c, m, d) => line('error', c, m, d),
    /** Logger turunan dengan kategori tetap. */
    child: (cat) => ({
      debug: (m, d) => line('debug', cat, m, d),
      info: (m, d) => line('info', cat, m, d),
      warn: (m, d) => line('warn', cat, m, d),
      error: (m, d) => line('error', cat, m, d),
    }),
    close: () => new Promise((r) => {
      try { if (_stream) _stream.end(() => r()); else r(); } catch { r(); }
    }),
  };

  line('info', 'start', 'logging aktif', { file: _file });
  return api;
}

/** Logger no-op agar modul dapat dipakai tanpa inisialisasi. */
function noopLogger() {
  const n = () => {};
  return {
    file: '', debug: n, info: n, warn: n, error: n, close: async () => {},
    child: () => ({ debug: n, info: n, warn: n, error: n }),
  };
}

module.exports = { createLogger, noopLogger, dailyFile, LEVELS };
