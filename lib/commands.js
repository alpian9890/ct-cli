'use strict';
/**
 * commands.js — implementasi semua subcommand ctsolver.
 */

const fs = require('fs');
const path = require('path');

const ui = require('./ui');
const settings = require('./settings');
const { login, ensureSession, logout } = require('../login');
const { BrowserPool } = require('../browser');
const worker = require('../worker');
const captcha = require('../captcha');
const captchaTypes = require('../captchatypes');
const account = require('./account');
const { APP_VERSION, loadSession, clearSession } = require('../appclient');

const ok = ui.ok;
const bad = ui.bad;
const warn = ui.warn;
const dim = ui.dim;
const C = ui.C;

/** Pool global per proses; selalu ditutup di akhir perintah. */
let pool = null;
function getPool() {
  if (!pool) {
    pool = new BrowserPool({
      port: settings.get('cdpPort'),
      chrome: settings.get('browser'),
      maxTokens: settings.get('maxTokens'),
      rssLimitMb: settings.get('rssLimitMb'),
      idleMs: settings.get('idleMs'),
    });
  }
  return pool;
}

async function closePool() {
  if (!pool) return;
  try {
    await pool.shutdown();
  } catch { /* abaikan */ }
  pool = null;
}

function maskSession(s) {
  return {
    uid: s.uid,
    username: s.username,
    token: s.ctToken ? String(s.ctToken).slice(0, 8) + '...' : null,
    age: s.savedAt ? Math.round((Date.now() - s.savedAt) / 1000) + 's' : null,
  };
}

// ---------------------------------------------------------------------------
// login / logout / status
// ---------------------------------------------------------------------------

async function loginCmd(args, flags) {
  const { session } = await ensureSession({ force: true });
  if (flags.has('json')) {
    console.log(JSON.stringify(maskSession(session)));
    return 0;
  }
  console.log(`${ok('LOGIN OK')} uid=${session.uid} token=${String(session.ctToken).slice(0, 8)}...`);
  console.log(dim('  sesi disimpan di cookies.json (tanpa password)'));
  return 0;
}

async function logoutCmd(args, flags) {
  const r = await logout();
  console.log(`logout -> ${r.status ?? '-'} ${String(r.body || '').trim()}`);
  await closePool();
  return 0;
}

async function statusCmd(args, flags) {
  const s = loadSession();
  const cfg = settings.all();
  const info = {
    version: APP_VERSION,
    session: s ? maskSession(s) : null,
    settings: {
      idleMs: cfg.idleMs,
      maxTokens: cfg.maxTokens,
      rssLimitMb: cfg.rssLimitMb,
      cdpPort: cfg.cdpPort,
      browser: cfg.browser,
    },
    browser: null,
  };

  // status browser: baca state file tanpa menyalakan browser
  try {
    const st = getPool().status();
    info.browser = st;
  } catch { /* abaikan */ }

  if (flags.has('json')) {
    console.log(JSON.stringify(info, null, 2));
    await closePool();
    return 0;
  }

  console.log(s ? `${ok('sesi aktif')} uid=${s.uid} user=${s.username}` : warn('belum login — jalankan: ctsolver login'));
  const b = info.browser;
  if (b) {
    console.log(`browser: ${b.alive ? ok('standby') : dim('mati')} ` +
      `rss=${b.rssMb}/${b.rssLimitMb}MB pid=${b.pid || '-'} token=${b.tokens}/${b.maxTokens}`);
  }
  await closePool();
  return 0;
}

// ---------------------------------------------------------------------------
// probe / types / doctor
// ---------------------------------------------------------------------------

async function probeCmd(args, flags) {
  const { session } = await ensureSession();
  const rows = [];
  const add = async (name, fn) => {
    const t = Date.now();
    try {
      const r = await fn();
      rows.push([name, String(r.status), `${Date.now() - t}ms`, String(r.text).slice(0, 56)]);
    } catch (e) {
      rows.push([name, 'ERR', `${Date.now() - t}ms`, e.message.slice(0, 56)]);
    }
  };

  await add('settings/session', () => worker.settingsSession(session));
  await add('user/status', () => worker.updateUserStatus(session, 'react app started', false));
  await add('user/statistics', () => worker.userStatistics(session));
  await add('settings/react', () => worker.settings());
  await add('CT GetMessages', () => worker.messages());
  await add('CT GetEmployeeRate', () => worker.todaysEarnings(session));

  if (flags.has('json')) {
    console.log(JSON.stringify(rows, null, 2));
    await closePool();
    return 0;
  }

  for (const r of rows) {
    const st = r[1] === '200' ? ok(r[1]) : bad(r[1]);
    console.log(`${r[0].padEnd(20)} ${st}  ${r[2].padEnd(8)} ${dim(r[3])}`);
  }
  const failed = rows.filter((r) => r[1] !== '200').length;
  await closePool();
  return failed ? 1 : 0;
}

async function typesCmd(args, flags) {
  const rows = captchaTypes.table().map((r) => [
    r.type,
    r.strategy === 'widget' ? ok('widget') : r.strategy === 'token' ? ok('token') : warn('proxy'),
    r.label,
  ]);
  if (flags.has('json')) {
    console.log(JSON.stringify(captchaTypes.table(), null, 2));
    return 0;
  }
  console.log(ui.table(rows, ['tipe', 'strategi', 'label']));
  console.log(dim('\nwidget = butuh interaksi di browser · token = otomatis · proxy = harus di halaman asli'));
  return 0;
}

async function doctorCmd(args, flags) {
  const cfg = settings.all();
  const checks = [];
  const add = (name, pass, detail) => checks.push({ name, pass, detail });

  add('node', process.version >= 'v18', process.version);

  const browserPath = cfg.browser;
  let browserOk = false;
  try {
    fs.accessSync(browserPath, fs.constants.X_OK);
    browserOk = true;
  } catch { /* tidak ada */ }
  add('browser', browserOk, browserPath);

  const s = loadSession();
  add('sesi', !!s, s ? `uid=${s.uid} user=${s.username}` : 'belum login');
  const accounts = account.list();
  add('akun', accounts.length > 0,
    accounts.length
      ? accounts.map((a) => `${a.name}(${a.role})`).join(', ')
      : 'tidak ada akun: set CTSOLVER_WORKER_USERNAME / CTSOLVER_ADMIN_USERNAME / CT_WORKER<N>_*');
  add('config', true, settings.where());

  if (flags.has('json')) {
    console.log(JSON.stringify(checks, null, 2));
    return checks.every((c) => c.pass) ? 0 : 1;
  }
  for (const c of checks) {
    console.log(`${c.pass ? ok('OK  ') : bad('FAIL')} ${c.name.padEnd(12)} ${dim(c.detail)}`);
  }
  return checks.every((c) => c.pass) ? 0 : 1;
}

// ---------------------------------------------------------------------------
// setting
// ---------------------------------------------------------------------------

async function settingCmd(args, flags) {
  const [sub = 'list', key, ...vals] = args;

  try {
    if (sub === 'get') {
      if (!key) throw new Error('gunakan: ctsolver setting get <kunci>');
      console.log(String(settings.get(key)));
      return 0;
    }
    if (sub === 'set') {
      if (!key || !vals.length) throw new Error('gunakan: ctsolver setting set <kunci> <nilai>');
      const v = settings.set(key, vals.join(' '));
      console.log(`${ok('tersimpan')} ${key} = ${v}  ${dim('(' + settings.where() + ')')}`);
      return 0;
    }
    if (sub === 'reset') {
      settings.reset(key);
      console.log(`${ok('direset')} ${key || 'semua kunci'}`);
      return 0;
    }
  } catch (e) {
    bad(e.message);
    return 2;
  }

  // list
  const cfg = settings.all();
  const rows = Object.keys(settings.DEFAULTS).map((k) => [
    k,
    String(cfg[k]),
    settings.DEFAULTS[k] === cfg[k] ? dim('default') : ok('diubah'),
  ]);
  if (flags.has('json')) {
    console.log(JSON.stringify(cfg, null, 2));
    return 0;
  }
  console.log(ui.table(rows, ['kunci', 'nilai', 'status']));
  console.log(dim(`\nfile: ${settings.where()}`));
  console.log(dim('ubah: ctsolver setting set <kunci> <nilai>'));
  return 0;
}

// ---------------------------------------------------------------------------
// browser
// ---------------------------------------------------------------------------

async function browserCmd(args, flags) {
  const sub = args[0] || 'status';
  const p = getPool();

  if (sub === 'start') {
    const t = Date.now();
    await p.acquire();
    const st = p.status();
    console.log(ok(`browser standby (${Date.now() - t}ms) rss=${st.rssMb}MB pid=${st.pid}`));
    p.disconnect(); // biarkan hidup sebagai standby
    pool = null;
    return 0;
  }
  if (sub === 'stop') {
    await p.shutdown();
    pool = null;
    console.log(ok('browser dimatikan'));
    return 0;
  }

  const st = p.status();
  if (flags.has('json')) {
    console.log(JSON.stringify(st, null, 2));
  } else {
    console.log(`alive=${st.alive} pid=${st.pid || '-'} rss=${st.rssMb}/${st.rssLimitMb}MB ` +
      `token=${st.tokens}/${st.maxTokens} idleSisa=${Math.round(st.idleLeftMs / 1000)}s`);
  }
  p.disconnect();
  pool = null;
  return 0;
}

// ---------------------------------------------------------------------------
// start / task
// ---------------------------------------------------------------------------

async function startCmd(args, flags) {
  const { session, reused } = await ensureSession();
  console.log(`${ok('siap')} uid=${session.uid} ${reused ? dim('(sesi tersimpan)') : dim('(login baru)')}`);

  const s = await worker.settingsSession(session);
  if (s.status === 200 && s.data) {
    console.log(`  skip tersisa: ${s.data.userSkips ? (s.data.skips.max - s.data.userSkips.counter) : '-'}/${s.data.skips?.max ?? '-'}`);
  } else {
    console.log(warn(`  settings/session -> ${s.status}`));
  }
  console.log(dim('  jalankan: ctsolver task 1'));
  await closePool();
  return 0;
}

async function taskCmd(args, flags) {
  const count = Math.max(1, parseInt(args[0], 10) || 1);
  const cfg = settings.all();

  const { session, reused } = await ensureSession();
  console.log(reused ? dim('memakai sesi tersimpan') : ok('login baru'));
  await worker.updateUserStatus(session, 'react app started', false);

  const p = getPool();
  let submitted = 0;
  let skipped = 0;

  try {
    for (let i = 1; i <= count; i++) {
      console.log(`\n${C.bold(`=== TUGAS ${i}/${count} ===`)}`);
      try {
        const r = await solveOne(p, session, cfg);
        if (r.skipped) skipped++;
        else if (r.ok) submitted++;
        console.log(r.skipped ? warn('  hasil: di-skip') : (r.ok ? ok('  hasil: terkirim') : warn('  hasil: tidak terkirim')));
      } catch (e) {
        console.log(bad(`  gagal: ${e.message}`));
      }
    }
  } finally {
    // WAJIB: tutup browser setelah selesai agar memori tidak terbebani
    await closePool();
    console.log(dim(`  browser ditutup · terkirim=${submitted} skip=${skipped}`));
  }
  return submitted > 0 ? 0 : 1;
}

/** Ambil satu captcha, tampilkan, jawab, kirim. */
async function solveOne(p, session, cfg) {
  const maxRetries = cfg.maxRetries || 20;

  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const r = await worker.newCaptcha(session);
    const c = r.data || {};

    if (!c.br || !c.page_url) {
      process.stdout.write(dim(`  [${attempt}] belum ada tugas, retry...\r`));
      await new Promise((x) => setTimeout(x, cfg.retryDelayMs || 3000));
      continue;
    }

    console.log(`\n${C.bold(`tugas #${attempt}`)} ${c.page_url}`);
    console.log(dim(`  site_key=${c.site_key} br=${c.br}`));

    const type = captchaTypes.detectType(c);
    const info = captchaTypes.describe(type);
    console.log(`  tipe: ${C.cyan(type)} ${dim('(' + info.label + ')')}`);

    if (!captchaTypes.isSupported(type)) {
      console.log(`  ${warn('tidak didukung lewat widget: ' + info.note)}`);
      const sk = await worker.captchaSkipped(session, c);
      console.log(`  skip -> ${sk.status} ${String(sk.text).slice(0, 80)}`);
      return { skipped: true, br: c.br };
    }

    // UA: pakai dari server, atau minta userAgentNew seperti APK
    let ua = c.user_agent;
    if (!ua) {
      try {
        const uaRes = await worker.userAgentNew(session, c.br);
        if (uaRes.status === 200 && typeof uaRes.data === 'string') ua = uaRes.data;
      } catch { /* opsional */ }
    }
    if (ua) console.log(dim(`  UA: ${ua.slice(0, 62)}...`));

    let res;
    try {
      res = await captcha.solveInBrowser(p, {
        pageUrl: c.page_url,
        siteKey: c.site_key,
        userAgent: ua,
        mode: (type === 'v3' || type === 'v3-enterprise') ? 'v3' : 'v2',
        widgetSize: info.widget || 'normal',
        timeoutMs: 90000,
      });
    } catch (e) {
      console.log(bad(`  browser error: ${e.message}`));
      const sk = await worker.captchaSkipped(session, c);
      console.log(`  skip -> ${sk.status} ${String(sk.text).slice(0, 80)}`);
      return { skipped: true, br: c.br };
    }

    if (res.skipped) {
      const sk = await worker.captchaSkipped(session, c);
      console.log(`  ${warn('skip')} -> ${sk.status} ${String(sk.text).slice(0, 80)}`);
      return { skipped: true, br: c.br };
    }

    if (!res.token) {
      console.log(bad(`  token tidak diperoleh (${res.error || 'unknown'})`));
      const sk = await worker.captchaSkipped(session, c);
      console.log(`  ${warn('skip')} -> ${sk.status} ${String(sk.text).slice(0, 80)}`);
      return { skipped: true, br: c.br };
    }

    console.log(ok(`  token diperoleh (${res.token.length} char)`));
    const resp = await worker.captchaResponse(session, { ...c, type }, res.token);
    console.log(`  kirim jawaban -> HTTP ${resp.status} ${String(resp.text).slice(0, 120)}`);
    return { ok: resp.status === 200, br: c.br };
  }

  throw new Error('tidak ada tugas setelah beberapa percobaan');
}

// ---------------------------------------------------------------------------
// account
// ---------------------------------------------------------------------------

/**
 * ctsolver account                       daftar akun
 * ctsolver account list [--role worker]  daftar akun
 * ctsolver account show [nama]           detail akun terpilih (tanpa password)
 * ctsolver account add <nama> <user> <pass> [--role worker|admin]
 * ctsolver account rm <nama>
 * ctsolver account use <nama>            set akun default (config)
 */
async function accountCmd(args, flags) {
  const [sub = 'list', ...rest] = args;

  try {
    if (sub === 'add') {
      const [name, username, password] = rest;
      const roleIdx = rest.indexOf('--role');
      const role = roleIdx >= 0 ? rest[roleIdx + 1] : 'worker';
      if (!name || !username || !password) {
        throw new Error('gunakan: ctsolver account add <nama> <username> <password> [--role worker|admin]');
      }
      const r = account.add(name, username, password, { role });
      console.log(`${ok('tersimpan')} akun "${r.name}" (${r.role}) ${dim('-> ' + r.file)}`);
      return 0;
    }

    if (sub === 'rm' || sub === 'remove') {
      const [name] = rest;
      if (!name) throw new Error('gunakan: ctsolver account rm <nama>');
      const r = account.remove(name);
      console.log(`${ok('dihapus')} akun "${r.name}"`);
      return 0;
    }

    if (sub === 'show') {
      const [name] = rest;
      const info = account.show({ name });
      if (flags.has('json')) { console.log(JSON.stringify(info, null, 2)); return info.error ? 1 : 0; }
      if (info.error) { bad(info.error); return 1; }
      console.log(`nama     : ${info.name}`);
      console.log(`peran    : ${info.role}`);
      console.log(`username : ${info.username}`);
      console.log(dim(`sumber   : ${info.source}`));
      return 0;
    }

    if (sub === 'use') {
      const [name] = rest;
      if (!name) throw new Error('gunakan: ctsolver account use <nama>');
      const found = account.list().find((a) => a.name.toLowerCase() === name.toLowerCase());
      if (!found) throw new Error(`akun "${name}" tidak ditemukan`);
      settings.set('account', found.name);
      console.log(`${ok('akun default')} ${found.name} (${found.role})`);
      return 0;
    }

    // list
    const roleFlag = rest.indexOf('--role');
    const role = roleFlag >= 0 ? rest[roleFlag + 1] : undefined;
    const rows = account.list({ role }).map((a) => [
      a.name,
      a.role === 'admin' ? warn('admin') : ok('worker'),
      a.username,
      dim(a.source),
    ]);
    if (flags.has('json')) { console.log(JSON.stringify(account.list({ role }), null, 2)); return 0; }
    if (!rows.length) {
      console.log(warn('belum ada akun.'));
      console.log(dim('  set env: CTSOLVER_WORKER_USERNAME / CTSOLVER_WORKER_PASSWORD'));
      console.log(dim('  atau   : ctsolver account add <nama> <username> <password> [--role admin]'));
      return 0;
    }
    console.log(ui.table(rows, ['nama', 'peran', 'username', 'sumber']));
    console.log(dim(`\nfile akun: ${account.FILE}`));
    return 0;
  } catch (e) {
    bad(e.message);
    return 2;
  }
}

module.exports = {
  account: accountCmd,
  login: loginCmd,
  logout: logoutCmd,
  status: statusCmd,
  probe: probeCmd,
  types: typesCmd,
  doctor: doctorCmd,
  setting: settingCmd,
  browser: browserCmd,
  start: startCmd,
  task: taskCmd,
};
