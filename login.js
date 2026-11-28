'use strict';
/**
 * login.js — autentikasi worker ke CAPTCHATypers
 *
 * Endpoint & format respons persis seperti AuthService.login di APK:
 *   POST https://worker.captchatypers.com/webservices/authenticate.ashx
 *        ?windowId=0&vno=<version>&username=<u>&password=<p>
 *   respons: "<uid>|<ctToken>"  ->  uid<=0 / -1 = gagal
 *
 * Catatan: aplikasi mengirim POST tanpa body (Content-Length: 0).
 */

const { CT_HOST, APP_VERSION, httpJson, loadSession, saveSession, clearSession } = require('./appclient');
const account = require('./lib/account');

const AUTH_URL = `${CT_HOST}/webservices/authenticate.ashx`;

/**
 * Login dan simpan sesi ke cookies.json.
 * @returns {Promise<{uid:number, ctToken:string, username:string, password:string}>}
 */
async function login(username, password) {
  if (!username || !password) throw new Error('username dan password wajib diisi');

  const url = `${AUTH_URL}?windowId=0&vno=${APP_VERSION}`
    + `&username=${encodeURIComponent(username)}&password=${encodeURIComponent(password)}`;

  const res = await httpJson('POST', url);

  if (res.status !== 200) {
    throw new Error(`authenticate.ashx HTTP ${res.status}: ${String(res.text).slice(0, 120)}`);
  }

  const raw = String(res.text);
  const [head, tail = ''] = raw.split('|');
  const uid = parseInt(head, 10);

  // Persis logika APK: isNaN / 0 / -1 => kredensial ditolak
  if (isNaN(uid) || uid === 0 || uid === -1) {
    throw new Error('Invalid credentials, please try again');
  }

  // password TIDAK disimpan (hanya uid+token yang diperlukan API)
  const session = { uid, ctToken: tail.trim(), username };
  saveSession(session);
  return session;
}

/**
 * Pakai sesi tersimpan bila masih ada, kalau tidak login ulang.
 * Kredensial diambil dari lib/account.js (banyak pola env / file akun).
 */
async function ensureSession({ force = false, account: accountName, username, password } = {}) {
  if (!force && !accountName && !username) {
    const existing = loadSession();
    if (existing) return { session: existing, reused: true };
  }
  const cred = account.resolveWorker({ name: accountName, username, password });
  const session = await login(cred.username, cred.password);
  return { session, reused: false, account: cred };
}

/** Logout: hentikan sesi di server lalu hapus sesi lokal. */
async function logout(session) {
  const s = session || loadSession();
  if (!s) return { skipped: true };
  const url = `${CT_HOST}/Webservices/stopcaptchav4.ashx?vno=${APP_VERSION}`
    + `&WINDOWID=6&EmployeeID=${s.uid}&Token=${encodeURIComponent(s.ctToken)}`;
  const res = await httpJson('GET', url);
  clearSession();
  return { status: res.status, body: String(res.text).trim() };
}

module.exports = { login, ensureSession, logout, AUTH_URL };
