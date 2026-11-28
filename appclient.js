'use strict';
/**
 * appclient.js — transport + signature replica ct-droid.apk v1.4.6
 *
 * Semua nilai diambil dari `assets/index.android.bundle`:
 *   modul 610 : API client (app-token, salt, endpoint)
 *   modul 615 : packForClient()  -> field `mn`
 *   modul 616 : moment()
 *   modul 617 : random-int
 *   modul 611 : md5
 *
 * Tanda tangan:
 *   ray   = md5(uid + '-' + APP_TOKEN + '-' + mn + '-' + SALT)
 *   crown = md5(username + '-' + mn + '-' + SALT + '-' + APP_TOKEN + '-' + response + '|' + md5(br))
 */

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const paths = require('./lib/paths');

// --- konstanta persis APK ---------------------------------------------------
const APP_TOKEN = 'f45f65565JYeew21135FZ55z43';
const SALT = 'crt647jj2oxCL3-322-14=$33d';
const LETTERS = 'abcdefghijklmonprstuqwxyz'; // urutan asli (ada typo di app)
const APP_VERSION = '1.4.6';

const CT_HOST = 'https://worker.captchatypers.com';
const BCS_HOST = 'https://bestcaptchasolver.com';

// Header yang dikirim axios 0.19.2 / OkHttp 3.12.12 di RN 0.63.4
const UA = 'okhttp/3.12.12';
const ACCEPT = 'application/json, text/plain, */*';

// --- signature -------------------------------------------------------------
const rndInt = (a, b) => (b === undefined ? Math.floor(Math.random() * (a + 1)) : Math.floor(Math.random() * (b - a + 1) + a));

function randomNumbers(count) {
  let out = '';
  for (let i = 0; i < count; i++) out += rndInt(0, 9);
  return out;
}

/**
 * generateTimestamp() apa adanya, termasuk bug penimpaan variabel `u`
 * di APK:
 *   if (o<=9) u = "0"+o;  if (l<=9) u = "0"+l;  if (s<=9) u = "0"+s;
 * Hasil akhirnya di-`format()` oleh moment, tetapi karena seluruh karakter
 * sudah berupa digit, keluarannya literal.
 */
function generateTimestamp(d = new Date()) {
  let n = String(d.getDate());
  let u = String(d.getMonth() + 1);
  const o = String(d.getSeconds());
  const l = String(d.getHours());
  const s = String(d.getMinutes());

  if (+n <= 9) n = '0' + n;
  if (+u <= 9) u = '0' + u;
  if (+o <= 9) u = '0' + o;
  if (+l <= 9) u = '0' + l;
  if (+s <= 9) u = '0' + s;

  return n + u + o + l + s;
}

/** addJunk(): sebelum tiap digit, sisipkan 1 huruf acak dengan peluang 50% */
function addJunk(str) {
  let out = '';
  for (const ch of str) {
    if (rndInt(0, 100) <= 50) out += LETTERS[rndInt(0, LETTERS.length - 1)];
    out += ch;
  }
  return out;
}

/** packForClient() -> nilai field `mn` */
function packForClient() {
  const reversed = generateTimestamp().split('').reverse().join('');
  const noisy = randomNumbers(3) + reversed + randomNumbers(3);
  return addJunk(noisy);
}

const md5 = (s) => crypto.createHash('md5').update(s).digest('hex');

/** ray: token per-request */
function rayFor(uid, mn) {
  return md5(`${uid}-${APP_TOKEN}-${mn}-${SALT}`);
}

/** crown: dipakai hanya saat mengirim jawaban captcha */
function crownFor(username, mn, response, br) {
  return md5(`${username}-${mn}-${SALT}-${APP_TOKEN}-${response}|${md5(String(br ?? ''))}`);
}

// --- HTTP ------------------------------------------------------------------
async function httpJson(method, url, body) {
  const headers = { Accept: ACCEPT, 'User-Agent': UA };
  let payload;
  if (body === undefined) {
    payload = undefined;
  } else {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }

  const res = await fetch(url, { method, headers, body: payload });
  const text = await res.text();

  let data = text;
  try {
    data = JSON.parse(text);
  } catch {
    /* biarkan string */
  }
  return { status: res.status, ok: res.ok, text, data };
}

// --- session store ---------------------------------------------------------
// Sesi disimpan di direktori data (~/.ctsolver), bukan di samping kode.
// Wajib: saat berjalan sebagai binary SEA, __dirname bukan tempat yang bisa ditulis.
const COOKIE_FILE = paths.FILES.cookies;
const LEGACY_COOKIE_FILE = path.join(__dirname, 'cookies.json');
const TTL_MS = 12 * 60 * 60 * 1000; // sesi dianggap segar 12 jam

/** Pindahkan cookies.json lama (di samping kode) ke direktori data. */
function migrateLegacyCookie() {
  try {
    if (fs.existsSync(COOKIE_FILE)) return;
    if (!fs.existsSync(LEGACY_COOKIE_FILE)) return;
    const raw = JSON.parse(fs.readFileSync(LEGACY_COOKIE_FILE, 'utf8'));
    if (raw && raw.session) {
      paths.writeJson(COOKIE_FILE, raw);
      try { fs.unlinkSync(LEGACY_COOKIE_FILE); } catch { /* biarkan */ }
    }
  } catch { /* migrasi best-effort */ }
}

function readStore() {
  migrateLegacyCookie();
  return paths.readJson(COOKIE_FILE) || {};
}

function writeStore(obj) {
  paths.writeJson(COOKIE_FILE, obj);
}

function loadSession({ ignoreTtl = false } = {}) {
  const store = readStore();
  const s = store.session;
  if (!s || !s.uid || !s.ctToken) return null;
  if (!ignoreTtl && s.savedAt && Date.now() - s.savedAt > TTL_MS) return null;
  return s;
}

function saveSession(session) {
  const store = readStore();
  // buang kredensial bila ada (defense-in-depth)
  const clean = { uid: session.uid, ctToken: session.ctToken, username: session.username };
  store.session = { ...clean, savedAt: Date.now() };
  writeStore(store);
}

function clearSession() {
  const store = readStore();
  delete store.session;
  writeStore(store);
}

module.exports = {
  APP_TOKEN, SALT, LETTERS, APP_VERSION, CT_HOST, BCS_HOST, UA, ACCEPT,
  md5, rndInt, randomNumbers, generateTimestamp, addJunk, packForClient, rayFor, crownFor,
  httpJson, COOKIE_FILE, loadSession, saveSession, clearSession,
};
