'use strict';
/**
 * account.js — manajemen akun ctsolver (worker & admin).
 *
 * Tujuan: TIDAK terikat pada satu nama environment variable. Akun bisa
 * berasal dari env dengan beberapa pola, atau dari file akun lokal.
 *
 * Urutan prioritas resolusi:
 *   1. argumen eksplisit (--username / --password)
 *   2. CTSOLVER_ACCOUNT=<nama>  -> pilih akun bernama <nama>
 *   3. env per-akun  : CTSOLVER_ACCOUNT_<NAMA>_USERNAME / _PASSWORD
 *   4. env worker    : CTSOLVER_WORKER_USERNAME / CTSOLVER_WORKER_PASSWORD
 *   5. env admin     : CTSOLVER_ADMIN_USERNAME  / CTSOLVER_ADMIN_PASSWORD
 *   6. env lama      : CT_WORKER<N>_USERNAME / _PASSWORD, CT_ADMIN_*
 *   7. file akun     : ~/.ctsolver/accounts.json
 *
 * Peran (role): 'worker' | 'admin'. Hanya akun worker yang dipakai untuk
 * mengerjakan captcha; admin untuk keperluan situs/administrasi.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');

const DIR = process.env.CTSOLVER_HOME || path.join(os.homedir(), '.ctsolver');
const FILE = path.join(DIR, 'accounts.json');

// ---------------------------------------------------------------------------
// file akun
// ---------------------------------------------------------------------------

function readFile() {
  try {
    const raw = JSON.parse(fs.readFileSync(FILE, 'utf8'));
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function writeFile(obj) {
  fs.mkdirSync(DIR, { recursive: true, mode: 0o700 });
  fs.writeFileSync(FILE, JSON.stringify(obj, null, 2) + '\n', { mode: 0o600 });
  // pastikan izin tetap ketat (berisi kata sandi)
  try { fs.chmodSync(FILE, 0o600); } catch { /* opsional */ }
}

// ---------------------------------------------------------------------------
// pengumpulan akun
// ---------------------------------------------------------------------------

/** Kumpulkan akun dari env (semua pola) dan file. */
function collect() {
  const found = [];
  const seenUsers = new Set();

  const add = (name, role, username, password, source) => {
    if (!username || !password) return;
    if (seenUsers.has(username)) return;
    seenUsers.add(username);
    found.push({ name, role, username, password, source });
  };

  // 3) per-akun: CTSOLVER_ACCOUNT_<NAMA>_USERNAME / _PASSWORD
  for (const key of Object.keys(process.env)) {
    const m = /^CTSOLVER_ACCOUNT_(.+)_USERNAME$/.exec(key);
    if (!m) continue;
    const raw = m[1];
    const name = raw.toLowerCase();
    const role = /ADMIN/.test(raw) ? 'admin' : 'worker';
    add(name, role, process.env[key], process.env[`CTSOLVER_ACCOUNT_${raw}_PASSWORD`],
      `env CTSOLVER_ACCOUNT_${raw}_*`);
  }

  // 4) worker generik
  add('worker', 'worker',
    process.env.CTSOLVER_WORKER_USERNAME,
    process.env.CTSOLVER_WORKER_PASSWORD,
    'env CTSOLVER_WORKER_*');

  // 5) admin generik
  add('admin', 'admin',
    process.env.CTSOLVER_ADMIN_USERNAME,
    process.env.CTSOLVER_ADMIN_PASSWORD,
    'env CTSOLVER_ADMIN_*');

  // 6a) format lama: CT_WORKER<N>_*
  const workers = [];
  for (const key of Object.keys(process.env)) {
    const m = /^CT_WORKER(\d+)_USERNAME$/.exec(key);
    if (m) workers.push(Number(m[1]));
  }
  for (const n of workers.sort((a, b) => a - b)) {
    add(`worker${n}`, 'worker',
      process.env[`CT_WORKER${n}_USERNAME`],
      process.env[`CT_WORKER${n}_PASSWORD`],
      `env CT_WORKER${n}_*`);
  }

  // 6b) format lama: CT_ADMIN_*
  add('admin', 'admin', process.env.CT_ADMIN_USERNAME, process.env.CT_ADMIN_PASSWORD, 'env CT_ADMIN_*');

  // 7) file akun (menimpa nama yang sama bila belum ada)
  const file = readFile();
  for (const [name, acc] of Object.entries(file)) {
    if (!acc || !acc.username || !acc.password) continue;
    if (seenUsers.has(acc.username)) continue;
    seenUsers.add(acc.username);
    found.push({
      name,
      role: acc.role === 'admin' ? 'admin' : 'worker',
      username: acc.username,
      password: acc.password,
      source: `file ${FILE}`,
    });
  }

  return found;
}

/** Daftar akun tanpa membocorkan kata sandi. */
function list({ role } = {}) {
  return collect()
    .filter((a) => !role || a.role === role)
    .map((a) => ({
      name: a.name,
      role: a.role,
      username: a.username,
      source: a.source,
    }));
}

// ---------------------------------------------------------------------------
// resolusi
// ---------------------------------------------------------------------------

/**
 * Pilih satu akun.
 * @param {{name?:string, role?:'worker'|'admin', username?:string, password?:string}} opts
 */
function resolve(opts = {}) {
  // 1) eksplisit
  if (opts.username && opts.password) {
    return {
      name: opts.name || 'explicit',
      role: opts.role || 'worker',
      username: opts.username,
      password: opts.password,
      source: 'argumen',
    };
  }

  const accounts = collect();
  const pickName = opts.name || process.env.CTSOLVER_ACCOUNT;
  const wantRole = opts.role || (pickName && /admin/i.test(pickName) ? 'admin' : null);

  let pool = accounts;
  if (pickName) {
    const want = String(pickName).toLowerCase();
    pool = accounts.filter((a) => a.name.toLowerCase() === want);
    if (!pool.length) {
      throw new Error(
        `akun "${pickName}" tidak ditemukan. tersedia: `
        + (accounts.map((a) => a.name).join(', ') || '(tidak ada)'),
      );
    }
  }
  if (wantRole) {
    const byRole = pool.filter((a) => a.role === wantRole);
    if (byRole.length) pool = byRole;
  }

  if (!pool.length) {
    throw new Error(
      'tidak ada akun yang tersedia. Gunakan salah satu:\n'
      + '  CTSOLVER_WORKER_USERNAME / CTSOLVER_WORKER_PASSWORD\n'
      + '  CTSOLVER_ADMIN_USERNAME  / CTSOLVER_ADMIN_PASSWORD\n'
      + '  CTSOLVER_ACCOUNT_<NAMA>_USERNAME / _PASSWORD\n'
      + `  atau: ctsolver account add <nama> <username> --role worker` ,
    );
  }
  return pool[0];
}

/** Kredensial worker untuk mengerjakan captcha. */
function resolveWorker(opts = {}) {
  return resolve({ ...opts, role: 'worker' });
}

/** Kredensial admin (situs CAPTCHATypers). */
function resolveAdmin(opts = {}) {
  return resolve({ ...opts, role: 'admin' });
}

// ---------------------------------------------------------------------------
// mutasi file akun
// ---------------------------------------------------------------------------

function add(name, username, password, { role = 'worker' } = {}) {
  if (!name || !username || !password) {
    throw new Error('butuh nama, username, dan password');
  }
  const file = readFile();
  file[name] = { username, password, role: role === 'admin' ? 'admin' : 'worker' };
  writeFile(file);
  return { name, role: file[name].role, file: FILE };
}

function remove(name) {
  const file = readFile();
  if (!(name in file)) throw new Error(`akun "${name}" tidak ada di ${FILE}`);
  delete file[name];
  writeFile(file);
  return { name, file: FILE };
}

/** Tampilkan satu akun terpilih tanpa kata sandi. */
function show(opts = {}) {
  try {
    const a = resolve(opts);
    return { name: a.name, role: a.role, username: a.username, source: a.source };
  } catch (e) {
    return { error: e.message };
  }
}

module.exports = {
  list, resolve, resolveWorker, resolveAdmin, add, remove, show,
  FILE, DIR,
};
