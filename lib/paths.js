'use strict';
/**
 * paths.js — lokasi data ctsolver yang terpusat.
 *
 * Semua state runtime disimpan di direktori data (default ~/.ctsolver),
 * BUKAN di samping kode. Ini wajib karena saat berjalan sebagai binary SEA
 * (satu file), direktori eksekusi bisa read-only atau berisi binary itu
 * sendiri.
 *
 * Override: CTSOLVER_HOME=/path/alternatif
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const HOME = os.homedir();
const DATA_DIR = process.env.CTSOLVER_HOME || path.join(HOME, '.ctsolver');

const FILES = {
  config: path.join(DATA_DIR, 'config.json'),
  accounts: path.join(DATA_DIR, 'accounts.json'),
  cookies: path.join(DATA_DIR, 'cookies.json'),
  browserState: path.join(DATA_DIR, 'browser-state.json'),
  profile: path.join(DATA_DIR, 'chrome-profile'),
};

/** Pastikan direktori data ada dengan izin ketat. */
function ensureDataDir() {
  fs.mkdirSync(DATA_DIR, { recursive: true, mode: 0o700 });
  try { fs.chmodSync(DATA_DIR, 0o700); } catch { /* opsional */ }
  return DATA_DIR;
}

/** Apakah direktori data sudah ada? */
function dataDirExists() {
  try {
    return fs.statSync(DATA_DIR).isDirectory();
  } catch {
    return false;
  }
}

/** Tulis file JSON dengan izin 0600 (berisi kredensial). */
function writeJson(file, obj) {
  ensureDataDir();
  fs.writeFileSync(file, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  try { fs.chmodSync(file, 0o600); } catch { /* opsional */ }
}

/** Baca file JSON; null bila tidak ada/rusak. */
function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

module.exports = {
  HOME, DATA_DIR, FILES, ensureDataDir, dataDirExists, writeJson, readJson,
};
