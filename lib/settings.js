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

const DIR = process.env.CTSOLVER_HOME || path.join(os.homedir(), '.ctsolver');
const FILE = path.join(DIR, 'config.json');

/** Cari binary browser: env -> lokasi umum -> PATH. */
function detectBrowser() {
  const fs = require('fs');
  const candidates = [
    process.env.BROWSER_FOR_CAPTCHATYPERS,
    process.env.CT_CHROME,
    '/usr/local/bin/seofast-chrome-headless-shell',
    '/root/.browser/chrome-headless-shell',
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
  return '/root/.browser/chrome-headless-shell'; // fallback (doctor akan menandai)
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
};

function ensureDir() {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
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

module.exports = { all, get, set, reset, where, detectBrowser, DEFAULTS, TYPES, DIR, FILE };
