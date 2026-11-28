#!/usr/bin/env node
'use strict';
/**
 * main.js — entrypoint ct-cli
 *
 * Perintah:
 *   login                 login & simpan sesi ke cookies.json
 *   status                tampilkan sesi + status browser
 *   settings              ambil settings/session dari server
 *   task [n]              kerjakan n captcha (default 1) secara manual
 *   probe                 cek kesehatan endpoint (tanpa captcha)
 *   browser <cmd>         status | start | stop  (lifecycle browser)
 *   logout                akhiri sesi
 *
 * Semua request API memakai signature 1:1 dari APK (lihat appclient.js).
 */

const { ensureSession, logout } = require('./login');
const { BrowserPool } = require('./browser');
const worker = require('./worker');
const captcha = require('./captcha');
const captchaTypes = require('./captchatypes');
const { APP_VERSION } = require('./appclient');

const pool = new BrowserPool();

const C = {
  reset: '\x1b[0m', dim: '\x1b[2m', bold: '\x1b[1m',
  green: '\x1b[32m', red: '\x1b[31m', yellow: '\x1b[33m', cyan: '\x1b[36m',
};
const ok = (s) => `${C.green}${s}${C.reset}`;
const bad = (s) => `${C.red}${s}${C.reset}`;
const warn = (s) => `${C.yellow}${s}${C.reset}`;
const dim = (s) => `${C.dim}${s}${C.reset}`;

function banner() {
  console.log(`${C.bold}ct-cli${C.reset} ${dim('v' + APP_VERSION + ' — request replica ct-droid.apk')}`);
}

function maskSession(s) {
  return {
    uid: s.uid,
    username: s.username,
    ctToken: s.ctToken ? s.ctToken.slice(0, 8) + '...' : null,
  };
}

// ---------------------------------------------------------------------------
// perintah
// ---------------------------------------------------------------------------

async function cmdLogin() {
  const { session, reused } = await ensureSession({ force: true });
  console.log(`${ok('LOGIN OK')} uid=${session.uid} token=${session.ctToken.slice(0, 8)}...`);
  if (reused) console.log(dim('  (sesi lama dipakai)'));
  console.log(dim(`  disimpan di cookies.json`));
}

async function cmdStatus() {
  // opportunistic idle-reap: bebaskan RAM bila browser menganggur lama
  await pool.reapIfIdle();
  const s = require('./appclient').loadSession();
  if (!s) {
    console.log(warn('belum login. jalankan: node main.js login'));
  } else {
    console.log(`${ok('sesi aktif')} ${JSON.stringify(maskSession(s))}`);
  }
  const st = pool.status();
  console.log(`browser: ${st.alive ? ok('standby') : dim('mati')} ` +
    `rss=${st.rssMb}MB/${st.rssLimitMb}MB token=${st.tokens}/${st.maxTokens} idle=${Math.round(st.idleMs / 1000)}s`);
}

async function cmdSettings() {
  const { session } = await ensureSession();
  const r = await worker.settingsSession(session);
  console.log(`settings/session -> HTTP ${r.status}`);
  if (r.status === 200) {
    const d = r.data || {};
    console.log(`  skips    : ${JSON.stringify(d.skips)}`);
    console.log(`  userSkips: ${JSON.stringify(d.userSkips)}`);
    console.log(`  misc     : ${Object.keys(d.misc || {}).join(', ')}`);
  } else {
    console.log(`  body: ${r.text.slice(0, 200)}`);
  }
}

function cmdTypes() {
  const rows = captchaTypes.table();
  console.log(`${'tipe'.padEnd(22)} ${'strategi'.padEnd(9)} ${'label'}`);
  console.log('-'.repeat(78));
  for (const r of rows) {
    const strat = r.strategy === 'widget' ? ok('widget')
      : r.strategy === 'token' ? ok('token')
      : warn('proxy ');
    console.log(`${r.type.padEnd(22)} ${strat.padEnd(18)} ${r.label}`);
    console.log(`${' '.repeat(22)} ${dim(r.note)}`);
  }
}

async function cmdProbe() {
  const { session } = await ensureSession();
  const rows = [];
  const add = async (name, fn) => {
    const t = Date.now();
    try {
      const r = await fn();
      rows.push([name, r.status, `${Date.now() - t}ms`, r.text.slice(0, 60)]);
    } catch (e) {
      rows.push([name, 'ERR', `${Date.now() - t}ms`, e.message.slice(0, 60)]);
    }
  };
  await add('settings/session', () => worker.settingsSession(session));
  await add('user/status', () => worker.updateUserStatus(session, 'react app started', false));
  await add('user/statistics', () => worker.userStatistics(session));
  await add('settings/react', () => worker.settings());
  await add('CT GetMessages', () => worker.messages());
  await add('CT GetEmployeeRate', () => worker.todaysEarnings(session));

  const w = [26, 6, 8];
  for (const r of rows) {
    const st = r[1] === 200 ? ok(String(r[1])) : bad(String(r[1]));
    console.log(`${r[0].padEnd(w[0])} ${st.padEnd(w[1] + 9)} ${r[2].padEnd(w[2])} ${dim(r[3])}`);
  }
}

/**
 * Kerjakan satu captcha: ambil -> tampilkan -> jawab.
 * Bila captcha tidak valid / kosong, IKUTI APK: retry (bukan kirim jawaban palsu).
 */
async function solveOne(session, { maxRetries = 20 } = {}) {
  for (let attempt = 1; attempt <= maxRetries; attempt++) {
    const r = await worker.newCaptcha(session);
    const c = r.data || {};

    if (!c.br || !c.page_url) {
      // APK: setTimeout(nextCaptcha, 3000) — tanpa error ke user
      process.stdout.write(dim(`  [${attempt}] belum ada tugas, retry 3s...\r`));
      await new Promise((x) => setTimeout(x, 3000));
      continue;
    }

    console.log(`\n${C.bold}tugas #${attempt}${C.reset} ${c.page_url}`);
    console.log(dim(`  site_key=${c.site_key} br=${c.br}`));

    const type = captchaTypes.detectType(c);
    const typeInfo = captchaTypes.describe(type);
    console.log(`  tipe: ${C.cyan}${type}${C.reset} ${dim('(' + typeInfo.label + ')')}`);

    // tipe yang tidak bisa di-widget-kan (mis. Cloudflare Challenge)
    if (!captchaTypes.isSupported(type)) {
      console.log(`  ${warn('tidak didukung lewat widget: ' + typeInfo.note)}`);
      const sk = await worker.captchaSkipped(session, c);
      console.log(`  skip -> ${sk.status} ${sk.text}`);
      return { skipped: true, br: c.br };
    }

    // v3: biasanya selesai otomatis, tidak perlu interaksi
    if (type === 'v3') {
      console.log(warn('  v3: token otomatis (tanpa klik).'));
    }

    // APK: setUserAgent() -> bila server tidak menyertakan UA, minta via
    // userAgentNew(account, captcha) lalu pakai UA itu untuk WebView.
    let ua = c.user_agent;
    if (!ua) {
      try {
        const uaRes = await worker.userAgentNew(session, c.br);
        if (uaRes.status === 200 && typeof uaRes.data === 'string') ua = uaRes.data;
      } catch { /* biarkan null */ }
    }
    if (ua) console.log(dim(`  UA: ${ua.slice(0, 70)}...`));

    // buka di browser untuk memperoleh token
    let res;
    try {
      res = await captcha.solveInBrowser(pool, {
        pageUrl: c.page_url,
        siteKey: c.site_key,
        userAgent: ua,
        mode: (type === 'v3' || type === 'v3-enterprise') ? 'v3' : 'v2',
        widgetSize: typeInfo.widget || 'normal',
        timeoutMs: 90000,
      });
    } catch (e) {
      console.log(bad(`  browser error: ${e.message}`));
      const sk = await worker.captchaSkipped(session, c);
      console.log(`  skip -> ${sk.status} ${sk.text}`);
      continue;
    }

    // ada tantangan gambar -> minta user memilih
    let token = res.token;
    if (!token && res.challenge && res.images.length) {
      const pick = await captcha.askGridSelection(res.images[0], res.grid?.rows || 3, res.grid?.cols || 3);
      if (pick.skip) {
        const sk = await worker.captchaSkipped(session, c);
        console.log(`  ${warn('skip')} -> ${sk.status} ${sk.text}`);
        return { skipped: true, br: c.br };
      }
      console.log(dim(`  pilihan: ${pick.auto ? 'otomatis (0)' : pick.cells.join(' ')}`));
      // lanjutkan menunggu token dari widget setelah interaksi
      token = await waitToken(pool, 45000);
    }

    if (!token) {
      console.log(bad(`  token tidak diperoleh (${res.error || res.log || 'unknown'})`));
      const sk = await worker.captchaSkipped(session, c);
      console.log(`  ${warn('skip')} -> ${sk.status} ${sk.text}`);
      return { skipped: true, br: c.br };
    }

    console.log(ok(`  token diperoleh (${token.length} char)`));
    const resp = await worker.captchaResponse(session, {
      ...c,
      type,
      userAgent: c.user_agent,
    }, token);
    console.log(`  kirim jawaban -> HTTP ${resp.status} ${resp.text.slice(0, 160)}`);
    return { ok: resp.status === 200, br: c.br, response: resp.data };
  }
  throw new Error('tidak ada tugas setelah beberapa percobaan');
}

/** Tunggu token muncul (dipakai setelah interaksi manual). */
async function waitToken(pool, timeoutMs) {
  const cdp = pool.cdp;
  if (!cdp) return null;
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const t = await cdp.evaluate('window.__ct && window.__ct.token');
      if (t) { pool.noteToken(); return t; }
      const lg = await cdp.evaluate('window.__ct && window.__ct.log');
      if (lg === 'frame-load-error' || lg === 'captcha-load-error') return null;
    } catch { return null; }
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

async function cmdTask(count) {
  const { session, reused } = await ensureSession();
  console.log(reused ? dim('memakai sesi tersimpan') : ok('login baru'));
  await worker.updateUserStatus(session, 'react app started', false);

  try {
    for (let i = 1; i <= count; i++) {
      console.log(`\n${C.bold}=== TUGAS ${i}/${count} ===${C.reset}`);
      try {
        const r = await solveOne(session);
        console.log(r.skipped ? warn('  hasil: di-skip') : ok('  hasil: terkirim'));
      } catch (e) {
        console.log(bad(`  gagal: ${e.message}`));
      }
    }
  } finally {
    // pastikan browser mati setelah semua tugas (hemat memori)
    await pool.shutdown();
    console.log(dim('  browser ditutup'));
  }
}

async function cmdBrowser(sub) {
  if (sub === 'start') {
    const t = Date.now();
    await pool.acquire();
    console.log(ok(`browser standby (${Date.now() - t}ms) rss=${pool.status().rssMb}MB`));
  } else if (sub === 'stop') {
    await pool.shutdown();
    console.log(ok('browser dimatikan'));
  } else {
    const st = pool.status();
    console.log(JSON.stringify(st, null, 2));
  }
  pool.disconnect();
}

async function cmdLogout() {
  const r = await logout();
  console.log(`logout -> ${r.status} ${r.body}`);
  await pool.shutdown();
}

// ---------------------------------------------------------------------------
// dispatch
// ---------------------------------------------------------------------------

(async () => {
  const [, , cmd = 'status', arg] = process.argv;
  banner();
  try {
    switch (cmd) {
      case 'login': await cmdLogin(); break;
      case 'status': await cmdStatus(); break;
      case 'settings': await cmdSettings(); break;
      case 'types': cmdTypes(); break;
      case 'probe': await cmdProbe(); break;
      case 'task': await cmdTask(Number(arg) || 1); break;
      case 'browser': await cmdBrowser(arg); break;
      case 'logout': await cmdLogout(); break;
      case 'help':
      default:
        console.log(`
perintah:
  login             login & simpan sesi
  status            sesi + status browser
  settings          ambil settings server
  probe             cek kesehatan endpoint
  types             daftar tipe captcha yang didukung
  task [n]          kerjakan n captcha secara manual
  browser start|stop|status
  logout
`);
    }
  } catch (e) {
    console.error(bad(`ERROR: ${e.message}`));
    process.exitCode = 1;
  } finally {
    // Selalu tutup browser agar memori tidak terbebani,
    // kecuali untuk perintah yang memang mengelola standby.
    if (cmd === 'browser' && (arg === 'start' || arg === 'status')) {
      pool.disconnect();
    } else {
      await pool.shutdown();
    }
  }
})();
