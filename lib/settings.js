'use strict';
/**
 * settings.js — konfigurasi persisten ctsolver (~/.ctsolver/config.json).
 *
 * Nilai bisa dioverride environment variable agar tetap kompatibel dengan
 * pemakaian lama (CT_BROWSER_*, CT_CHROME, BROWSER_FOR_CAPTCHATYPERS).
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const paths = require('./paths');

// Semua path mengikuti user yang menjalankan (os.homedir), BUKAN /root tetap.
const DIR = paths.DATA_DIR;
const FILE = paths.FILES.config;

/** Cari binary browser: env -> lokasi umum -> PATH. */
function detectBrowser() {
  const fs = require('fs');
  const candidates = [
    process.env.BROWSER_FOR_CAPTCHATYPERS,
    process.env.CT_CHROME,
    '/usr/local/bin/seofast-chrome-headless-shell',
    require('path').join(require('os').homedir(), '.browser', 'chrome-headless-shell'),
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chrome-headless-shell',
  ].filter(Boolean);

  for (const c of candidates) {
    try { fs.accessSync(c, fs.constants.X_OK); return c; } catch { /* lanjut */ }
  }
  // cari di PATH
  const names = ['chrome-headless-shell', 'chromium', 'chromium-browser', 'google-chrome'];
  const dirs = (process.env.PATH || '').split(':').filter(Boolean);
  for (const n of names) {
    for (const d of dirs) {
      const p = require('path').join(d, n);
      try { fs.accessSync(p, fs.constants.X_OK); return p; } catch { /* lanjut */ }
    }
  }
  // fallback netral: doctor akan menandai bila tidak ada
  return 'chrome-headless-shell';
}

const DEFAULTS = {
  idleMs: 10 * 60 * 1000,
  maxTokens: 40,
  rssLimitMb: 750,
  cdpPort: 9500,
  browser: detectBrowser(),
  maxRetries: 20,
  retryDelayMs: 3000,
  account: '',
  // preferensi UI (mirip aplikasi Android)
  type: '',                 // '' = semua tipe captcha
  sound: '1',
  vibrate: '1',
  includeFuncaptcha: '1',
  preferPopup: '0',          // '1' = default Opsi B (popup/tab), '0' = iframe
  extMode: 'iframe',         // 'iframe' = di dashboard, 'popup' = tab/jendela baru
  priority: '0',             // 0..100 (langkah 5) — sama seperti APK (/ct/priority)
  dark: '1',
};

/** Kunci -> env var (kompatibilitas). */
const ENV = {
  idleMs: 'CT_BROWSER_IDLE_MS',
  maxTokens: 'CT_BROWSER_MAX_TOKENS',
  rssLimitMb: 'CT_BROWSER_RSS_LIMIT_MB',
  cdpPort: 'CT_CDP_PORT',
  browser: 'CT_CHROME',
  maxRetries: 'CT_MAX_RETRIES',
  retryDelayMs: 'CT_RETRY_DELAY_MS',
  account: 'CTSOLVER_ACCOUNT',
};

const TYPES = {
  idleMs: 'number',
  maxTokens: 'number',
  rssLimitMb: 'number',
  cdpPort: 'number',
  browser: 'string',
  maxRetries: 'number',
  retryDelayMs: 'number',
  account: 'string',
  type: 'string',
  sound: 'string',
  vibrate: 'string',
  includeFuncaptcha: 'string',
  dark: 'string',
};

function ensureDir() {
  paths.ensureDataDir();
}

function readFileCfg() {
  try {
    return JSON.parse(fs.readFileSync(FILE, 'utf8')) || {};
  } catch {
    return {};
  }
}

function writeFileCfg(obj) {
  ensureDir();
  fs.writeFileSync(FILE, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
}

/** Semua nilai efektif (default <- file <- env). */
function all() {
  const cfg = { ...DEFAULTS, ...readFileCfg() };
  for (const [key, envKey] of Object.entries(ENV)) {
    if (process.env[envKey] !== undefined && process.env[envKey] !== '') {
      cfg[key] = coerce(key, process.env[envKey]);
    }
  }
  return cfg;
}

function get(key) {
  const cfg = all();
  if (!(key in DEFAULTS)) throw new Error(`kunci tidak dikenal: ${key}`);
  return cfg[key];
}

function coerce(key, value) {
  if (TYPES[key] === 'number') {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) throw new Error(`${key} harus angka >= 0`);
    return n;
  }
  return String(value);
}

function set(key, value) {
  if (!(key in DEFAULTS)) throw new Error(`kunci tidak dikenal: ${key}`);
  const cfg = readFileCfg();
  cfg[key] = coerce(key, value);
  writeFileCfg(cfg);
  return cfg[key];
}

/**
 * Tulis config default lengkap bila belum ada.
 * Dipakai `install` agar config selalu berisi nilai yang bisa diedit.
 */
function initialise() {
  if (fs.existsSync(FILE)) return { created: false, file: FILE };
  const cfg = {};
  for (const [k, v] of Object.entries(DEFAULTS)) cfg[k] = v;
  // browser disimpan sebagai path hasil deteksi, agar mudah diubah user
  cfg.browser = detectBrowser();
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(FILE, JSON.stringify(cfg, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(FILE, 0o600); } catch { /* opsional */ }
  return { created: true, file: FILE };
}

function reset(key) {
  const cfg = readFileCfg();
  if (key) {
    delete cfg[key];
  } else {
    for (const k of Object.keys(cfg)) delete cfg[k];
  }
  writeFileCfg(cfg);
}

function where() {
  return FILE;
}

module.exports = {
  all, get, set, reset, initialise, where, detectBrowser, DEFAULTS, TYPES, DIR, FILE,
};
