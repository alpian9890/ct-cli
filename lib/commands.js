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
const { LiveStatus, CommandLine } = require('./repl');
const inputHub = require('./input');
const installer = require('./install');
const { confirm } = require('./confirm');
const localmode = require('./localmode');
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
    ui.error(e.message);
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

/**
 * Slash command yang tersedia saat `ctsolver start` berjalan.
 * Saran perintah ditampilkan otomatis ketika pengguna mengetik '/'.
 */
const START_COMMANDS = [
  { name: 'setting', desc: 'lihat semua pengaturan' },
  { name: 'priority', args: '<angka>', desc: 'ubah prioritas tugas (0 = normal)' },
  { name: 'type', args: '[tipe|auto]', desc: 'pilih tipe captcha yang dikerjakan' },
  { name: 'types', desc: 'daftar tipe captcha yang didukung' },
  { name: 'skip', desc: 'lewati captcha yang sedang tampil' },
  { name: 'reload', desc: 'minta gambar captcha baru' },
  { name: 'stop', desc: 'berhenti mengerjakan tugas (tetap di aplikasi)' },
  { name: 'resume', desc: 'lanjut mengerjakan tugas' },
  { name: 'stats', desc: 'statistik sesi ini' },
  { name: 'help', desc: 'bantuan perintah' },
  { name: 'exit', desc: 'keluar aplikasi' },
  { name: 'quit', desc: 'keluar aplikasi' },
];

/**
 * ctsolver start — setara tombol Start di APK.
 *
 * Loop: minta captcha -> bila belum ada, retry tiap retryDelayMs (3000 ms)
 * sambil menampilkan elapsed time beranimasi -> tugas datang -> indikator
 * berhenti -> kerjakan -> selesai -> indikator mulai lagi dari 00:00.
 *
 * Saat pengguna mengetik (slash command), task otomatis PAUSE; setelah
 * perintah selesai, task lanjut sendiri. Sama seperti aplikasi Android.
 */
async function startCmd(args, flags) {
  // --local [port]: jalankan UI web di localhost, bukan mode terminal
  const loc = localmode.parseLocal(args);
  if (loc.enabled) {
    const cfg = settings.all();
    const { session, reused } = await ensureSession();

    console.log(`${ok('siap')} uid=${session.uid} ${reused ? dim('(sesi tersimpan)') : dim('(login baru)')}`);
    // Mode web mengelola browser sendiri (standby, dimatikan saat quit).
    await localmode.runLocal({ port: loc.port, session, cfg, mode: loc.mode });
    return 0;
  }

  const cfg = settings.all();
  const { session, reused } = await ensureSession();
  const p = getPool();

  const live = new LiveStatus({ label: 'menunggu tugas' });
  live.log(`${ok('siap')} uid=${session.uid} ${reused ? dim('(sesi tersimpan)') : dim('(login baru)')}`);

  // Prioritas worker (sama seperti APK: POST /ct/priority).
  try {
    const pr = String(cfg.priority ?? '0');
    const rp = await worker.updateWorkerPriority(session, pr);
    live.log(`  prioritas: ${pr} (HTTP ${rp.status})`);
  } catch { /* opsional */ }

  // status sesi (retry sudah ditangani worker)
  const ss = await worker.settingsSession(session);
  if (ss.status === 200 && ss.data) {
    const left = ss.data.userSkips && ss.data.skips
      ? ss.data.skips.max - ss.data.userSkips.counter
      : '-';
    live.log(`  skip tersisa: ${left}/${ss.data.skips?.max ?? '-'}`);
  }

  const state = {
    running: true,      // false = user menekan /stop
    paused: false,      // true saat user mengetik / setelah /stop
    exit: false,
    priority: null,
    type: null,         // null = semua tipe
    submitted: 0,
    skipped: 0,
    round: 0,
    seq: Promise.resolve(), // antrean aksi
  };

  const submit = (line) => { state.seq = state.seq.then(() => handleCommand(line)).catch(() => {}); };

  inputHub.enableRepl();

  const cmdline = new CommandLine({
    hub: inputHub,
    commands: START_COMMANDS,
    onSubmit: submit,
    onType: () => {
      // pause task selama pengguna mengetik
      if (!state.paused) {
        state.paused = true;
        live.pause();
      }
    },
    onCancel: () => {
      state.paused = !state.running;
      if (state.running) live.resume();
      else live.stop();
    },
    // Ctrl+C: hentikan aplikasi sepenuhnya (keluar dari loop & tutup browser)
    onInterrupt: () => {
      console.log(warn('  dihentikan (Ctrl+C)'));
      state.exit = true;
      state.running = false;
      inputHub.abort();
    },
  });

  async function handleCommand(line) {
    const raw = line.replace(/^\//, '').trim();
    const [name, ...rest] = raw.split(/\s+/);
    const arg = rest.join(' ').trim();
    const cmd = (name || '').toLowerCase();

    // pause selama perintah diproses
    const wasPaused = state.paused;
    state.paused = true;
    live.pause();

    try {
      switch (cmd) {
        case 'help':
          console.log('\nperintah tersedia:');
          for (const c of START_COMMANDS) {
            console.log(`  /${c.name} ${c.args || ''}`.padEnd(26) + dim(c.desc));
          }
          break;

        case 'setting':
        case 'settings': {
          const cur = settings.all();
          console.log(ui.table(
            Object.keys(settings.DEFAULTS).map((k) => [k, String(cur[k])]),
            ['kunci', 'nilai'],
          ));
          console.log(dim(`  prioritas: ${state.priority ?? 'default'} · tipe: ${state.type ?? 'semua'}`));
          break;
        }

        case 'priority': {
          if (!arg) { console.log(`prioritas saat ini: ${state.priority ?? 'default'}`); break; }
          if (arg.toLowerCase() === 'default' || arg.toLowerCase() === 'reset') {
            state.priority = null;
            console.log(ok('prioritas direset ke default'));
            break;
          }
          const n = parseInt(arg, 10);
          if (!Number.isFinite(n) || n < 0) { bad('prioritas harus angka >= 0'); break; }
          const r = await worker.updateWorkerPriority(session, n);
          state.priority = n;
          console.log(`${ok('prioritas')} ${n} -> HTTP ${r.status} ${String(r.text).slice(0, 40)}`);
          break;
        }

        case 'type': {
          if (!arg) { console.log(`tipe aktif: ${state.type ?? 'semua'}`); break; }
          if (arg.toLowerCase() === 'auto' || arg.toLowerCase() === 'semua') {
            state.type = null;
            console.log(ok('semua tipe captcha akan dikerjakan'));
            break;
          }
          const t = arg.toLowerCase();
          const known = captchaTypes.table().map((x) => x.type);
          if (!known.includes(t)) {
            ui.error(`tipe tidak dikenal: ${t}`);
            console.log(dim('  pilihan: ' + known.join(', ')));
            break;
          }
          state.type = t;
          console.log(`${ok('tipe')} hanya ${t} (${captchaTypes.describe(t).label})`);
          break;
        }

        case 'types':
          await typesCmd([], flags);
          break;

        case 'stats':
          console.log(`terkirim=${state.submitted} skip=${state.skipped} ronde=${state.round}`);
          break;

        case 'skip':
          if (inputHub.hint('skip')) {
            console.log(dim('  /skip diteruskan ke captcha aktif'));
          } else {
            state.hint = 'skip';
            console.log(dim('  isyarat skip disiapkan untuk captcha berikutnya'));
          }
          break;

        case 'reload':
          if (inputHub.hint('reload')) {
            console.log(dim('  /reload diteruskan ke captcha aktif'));
          } else {
            state.hint = 'reload';
            console.log(dim('  isyarat reload disiapkan untuk captcha berikutnya'));
          }
          break;

        case 'stop':
          state.running = false;
          live.stop();
          // hentikan prompt captcha yang sedang menunggu (bila ada)
          inputHub.abort();
          console.log(warn('  task dihentikan. /resume untuk lanjut · /exit untuk keluar'));
          break;

        case 'resume':
          state.running = true;
          checkedResume = true;
          live.start('menunggu tugas');
          break;

        case 'exit':
        case 'quit':
          state.exit = true;
          state.running = false;
          console.log(dim('  keluar...'));
          break;

        case 'clear':
          process.stdout.write('\x1b[2J\x1b[H');
          break;

        default:
          ui.error(`perintah tidak dikenal: /${cmd}`);
          console.log(dim('  ketik /help'));
      }
    } catch (e) {
      ui.error(e.message);
    } finally {
      if (state.exit) return;
      if (state.running) {
        state.paused = false;
        live.resume();
        if (!live.timer) live.start('menunggu tugas');
        // bila captcha masih menunggu jawaban, tampilkan lagi prompt-nya
        setTimeout(() => inputHub.reprint(), 0);
      } else if (!wasPaused) {
        state.paused = true;
      }
    }
  }

  let checkedResume = false;
  function setReplHint(hint) {
    state.hint = hint;
    console.log(dim(`  isyarat ${hint} dikirim ke task aktif`));
  }

  // Pastikan browser selalu ditutup, termasuk saat SIGINT/SIGTERM/timeout.
  let cleaningUp = false;
  const onSignal = async (sig) => {
    state.exit = true;
    state.running = false;
    // SIGTERM/SIGHUP: keluar segera (mis. saat timeout/systemd stop)
    if (sig !== 'SIGINT' && !cleaningUp) {
      cleaningUp = true;
      try { cmdline.stop(); } catch { /* abaikan */ }
      try { inputHub.disableRepl(); } catch { /* abaikan */ }
      try { await closePool(); } catch { /* abaikan */ }
      process.exit(0);
    }
  };
  const hInt = () => onSignal('SIGINT');
  const hTerm = () => onSignal('SIGTERM');
  const hHup = () => onSignal('SIGHUP');
  process.on('SIGINT', hInt);
  process.on('SIGTERM', hTerm);
  process.on('SIGHUP', hHup);

  try {
    await worker.updateUserStatus(session, 'react app started', false);

    while (!state.exit) {
      if (!state.running) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }

      state.round += 1;
      state.hint = null;
      live.start('menunggu tugas');

      // --- minta captcha (retry 3000ms) --------------------------------
      let captchaPayload = null;
      while (!state.exit && state.running) {
        const r = await worker.newCaptcha(session);
        const c = r.data || {};
        if (c.br && c.page_url) {
          // filter tipe bila pengguna memilih
          const t = captchaTypes.detectType(c);
          if (state.type && t !== state.type) {
            await worker.captchaSkipped(session, c);
            state.skipped += 1;
            await new Promise((res) => setTimeout(res, cfg.retryDelayMs || 3000));
            continue;
          }
          captchaPayload = c;
          break;
        }
        await new Promise((res) => setTimeout(res, cfg.retryDelayMs || 3000));
      }

      if (!captchaPayload || state.exit) break;

      live.stop();
      console.log(`\n${C.bold(`tugas #${state.round}`)} ${captchaPayload.page_url}`);
      const type = captchaTypes.detectType(captchaPayload);
      const info = captchaTypes.describe(type);
      console.log(`  tipe: ${C.cyan(type)} ${dim('(' + info.label + ')')}`);

      const result = await solveGivenCaptcha(p, session, captchaPayload, type, info, cfg, state, live);
      if (result.stopped) {
        // /stop: hentikan TUGAS, bukan aplikasi. Kembali ke status idle
        // (loop atas akan menunggu karena state.running = false).
        console.log(dim('  tugas dihentikan'));
        continue;
      }
      if (result.skipped) state.skipped += 1;
      else if (result.ok) state.submitted += 1;

      console.log(result.skipped ? warn('  hasil: di-skip')
        : result.ok ? ok('  hasil: terkirim')
          : warn('  hasil: tidak terkirim'));
      console.log(dim(`  total: terkirim=${state.submitted} skip=${state.skipped}`));
    }
  } finally {
    process.removeListener('SIGINT', hInt);
    process.removeListener('SIGTERM', hTerm);
    process.removeListener('SIGHUP', hHup);
    cmdline.stop();
    inputHub.disableRepl();
    live.stop();
    await closePool();
    console.log(dim('  browser ditutup'));
  }

  return state.submitted > 0 ? 0 : 1;
}

/** Kerjakan captcha yang sudah didapat (dipakai start). */
async function solveGivenCaptcha(p, session, c, type, info, cfg, state, live) {
  if (!captchaTypes.isSupported(type)) {
    console.log(`  ${warn('tidak didukung lewat widget: ' + info.note)}`);
    const sk = await worker.captchaSkipped(session, c);
    return { skipped: true };
  }

  let ua = c.user_agent;
  if (!ua) {
    try {
      const uaRes = await worker.userAgentNew(session, c.br);
      if (uaRes.status === 200 && typeof uaRes.data === 'string') ua = uaRes.data;
    } catch { /* opsional */ }
  }

  let res;
  try {
    res = await captcha.solveInBrowser(p, {
      pageUrl: c.page_url,
      siteKey: c.site_key,
      userAgent: ua,
      mode: (type === 'v3' || type === 'v3-enterprise') ? 'v3' : 'v2',
      widgetSize: info.widget || 'normal',
      timeoutMs: 90000,
      // isyarat dari slash command (/skip, /reload)
      getHint: () => state.hint,
      clearHint: () => { state.hint = null; },
    });
  } catch (e) {
    console.log(bad(`  browser error: ${e.message}`));
    await worker.captchaSkipped(session, c);
    return { skipped: true };
  }

  if (res.stopped) {
    // pengguna meminta berhenti: jangan kirim skip palsu
    return { stopped: true };
  }

  if (res.skipped) {
    const sk = await worker.captchaSkipped(session, c);
    console.log(`  ${warn('skip')} -> ${sk.status}`);
    return { skipped: true };
  }

  if (!res.token) {
    console.log(bad(`  token tidak diperoleh (${res.error || 'unknown'})`));
    const sk = await worker.captchaSkipped(session, c);
    console.log(`  ${warn('skip')} -> ${sk.status}`);
    return { skipped: true };
  }

  console.log(ok(`  token diperoleh (${res.token.length} char)`));
  const resp = await worker.captchaResponse(session, { ...c, type }, res.token);
  console.log(`  kirim jawaban -> HTTP ${resp.status} ${String(resp.text).slice(0, 120)}`);
  return { ok: resp.status === 200 };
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
// install / uninstall
// ---------------------------------------------------------------------------

/**
 * ctsolver install [--from <path>] [--bin <path>] [--force]
 */
async function installCmd(args, flags) {
  const get = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };

  if (args[0] === 'status') return installStatusCmd(args.slice(1), flags);

  try {
    const r = installer.install({
      from: get('--from'),
      bin: get('--bin'),
      force: flags.has('force') || args.includes('--force'),
    });

    const u = r.user || installer.currentUser();
    const ow = r.owner;

    console.log(`${ok('terpasang')} ${r.target}`);
    // Info pemilik: penting agar user tahu siapa yang memasang & siapa yang
    // bisa menghapusnya nanti.
    console.log(`  ${C.bold('pemilik')} : ${u.isRoot ? warn(u.label) : u.label}`
      + dim(`  (uid=${u.uid ?? '-'} home=${u.home})`));
    if (ow) {
      console.log(dim(`  berkas  : user ${ow.name} (uid=${ow.uid})`) );
      if (!ow.writable) {
        console.log(warn('  catatan : hanya pemilik/root yang bisa menghapus berkas ini'));
      }
    }
    console.log(dim(`  sumber  : ${r.source}`));
    if (r.dataDir) console.log(dim(`  config  : ${r.dataDir}`));
    for (const n of r.notes) console.log(warn(`  ${n}`));
    if (r.needsSwap) {
      console.log(warn('  binary baru BELUM menggantikan target (sedang dipakai).'));
      return 0;
    }
    console.log(dim('  jalankan: ctsolver --help'));
    return 0;
  } catch (e) {
    ui.error(e.message);
    return 1;
  }
}

/**
 * ctsolver install status [--json]
 */
async function installStatusCmd(args, flags) {
  const get = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };

  const st = installer.status({ bin: get('--bin') });

  if (flags.has('json')) {
    console.log(JSON.stringify(st, null, 2));
    return 0;
  }

  const u = st.user;
  console.log(`${C.bold('pengguna aktif')} : ${u.isRoot ? warn(u.label) : u.label}`
    + dim(`  (uid=${u.uid ?? '-'} home=${u.home})`));

  console.log(`\n${C.bold('binary')}`);
  if (!st.installs.length) {
    console.log(warn('  belum terpasang'));
    for (const c of st.binCandidates) console.log(dim(`    dicek: ${c}`));
  } else {
    for (const i of st.installs) {
      const mark = i.isCtsolver ? ok('ctsolver') : bad('bukan ctsolver');
      console.log(`  ${i.path}`);
      console.log(`    ${mark}  versi=${i.version || '?'}  dapat-dihapus=${i.writable ? 'ya' : 'tidak'}`);
      if (i.installedBy) {
        const ib = i.installedBy;
        console.log(dim(`    dipasang oleh: ${ib.name}${ib.isRoot ? ' (root)' : ''}`
          + `  pada ${i.installedAt || '?'}`));
      }
      if (i.owner) {
        console.log(dim(`    pemilik berkas: ${i.owner.name} (uid=${i.owner.uid})`));
      }
      if (i.sha256) console.log(dim(`    sha256: ${i.sha256.slice(0, 32)}...`));
    }
  }

  console.log(`\n${C.bold('konfigurasi')}`);
  const d = st.dataDir;
  console.log(`  ${d.path} ${d.exists ? dim('(ada)') : warn('(belum ada)')}`);
  if (d.owner) console.log(dim(`    pemilik: ${d.owner.name} (uid=${d.owner.uid})`));
  for (const f of d.files) {
    console.log(dim(`    ${f.name.padEnd(13)} ${f.path}`));
  }

  return 0;
}

/**
 * ctsolver uninstall [--bin <path>] [--keep-config] [--force] [--dry-run]
 */
async function uninstallCmd(args, flags) {
  const get = (name) => {
    const i = args.indexOf(name);
    return i >= 0 ? args[i + 1] : undefined;
  };
  const has = (n) => flags.has(n.replace(/^--/, '')) || args.includes(n);

  const yes = has('--yes') || has('-y');
  const dryRun = has('--dry-run');
  const keepConfig = has('--keep-config');

  try {
    // tampilkan rencana lebih dulu, lalu minta konfirmasi (kecuali --yes/--dry-run)
    const plan = installer.uninstall({
      bin: get('--bin'), keepConfig, force: has('--force'), dryRun: true,
    });

    if (!plan.removed.length) {
      console.log(warn('tidak ada yang bisa dihapus'));
      for (const x of plan.skipped) console.log(dim(`  ${x.file} (${x.reason})`));
      return 0;
    }

    const u = plan.user || installer.currentUser();
    console.log(`  ${C.bold('pengguna')} : ${u.isRoot ? warn(u.label) : u.label}`
      + dim(`  (uid=${u.uid ?? '-'})`));
    if (plan.installedBy) {
      const ib = plan.installedBy;
      console.log(dim(`  dipasang : ${ib.name}${ib.isRoot ? ' (root)' : ''}`));
    }

    console.log('akan dihapus:');
    for (const x of plan.removed) console.log(`  ${x.file}`);
    for (const x of plan.skipped) console.log(dim(`  dilewati: ${x.file} (${x.reason})`));

    if (dryRun) return 0;

    if (!yes) {
      const okDel = await confirm('Do you want to uninstall this app?');
      if (!okDel) {
        console.log(dim('dibatalkan'));
        return 0;
      }
    }

    const r = installer.uninstall({
      bin: get('--bin'), keepConfig, force: has('--force'), dryRun: false,
    });

    if (r.dryRun) console.log(warn('mode dry-run: tidak ada yang dihapus'));

    for (const x of r.removed) console.log(`${ok(r.dryRun ? 'akan dihapus' : 'dihapus')} ${x.file}`);
    for (const x of r.skipped) {
      const msg = `${dim('dilewati')} ${x.file} ${dim('(' + x.reason + ')')}`;
      console.log(msg);
    }
    for (const n of r.notes) console.log(warn(`  ${n}`));

    if (!r.removed.length) {
      console.log(warn('tidak ada yang dihapus'));
      return 0;
    }
    return 0;
  } catch (e) {
    ui.error(e.message);
    return 1;
  }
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
    ui.error(e.message);
    return 2;
  }
}


/**
 * ctsolver proxy [status|guide|on|off]
 *
 * reCAPTCHA mengikat token pada origin page_url. Agar widget asli bisa tampil
 * di browser pengguna, permintaan ke http://<page_url-host>/ harus melewati
 * proxy lokal ctsolver. Setelan itu ada di BROWSER/OS, bukan di halaman web:
 * JavaScript di halaman tidak diizinkan mengubah proxy browser (alasan
 * keamanan), jadi halaman UI hanya bisa memeriksa, bukan menyetel.
 */
const PROXY_PORT_DEFAULT = 8899;

function proxyGuideLines(port) {
  const addr = `127.0.0.1:${port}`;
  return [
    'KENAPA PERLU PROXY',
    '  Token reCAPTCHA terikat pada origin halaman (mis. http://contoh.com).',
    '  Agar widget asli dirender di origin itu, browser harus mengarahkan',
    `  permintaan http://contoh.com/ ke proxy lokal ctsolver di ${addr}.`,
    '  Ini setelan BROWSER/OS, sehingga tidak bisa dilakukan dari halaman web.',
    '',
    'ANDROID — Chrome (lewat setelan Wi-Fi)',
    '  1. Setelan > Jaringan & internet > Wi-Fi > ketuk jaringan yang aktif',
    '  2. Ubah jaringan > Opsi lanjutan > Proxy > Manual',
    `  3. Nama host: 127.0.0.1    Port: ${port}`,
    '  4. Simpan, lalu buka ulang halaman verifikasi.',
    '  Catatan: berlaku untuk seluruh perangkat selama Wi-Fi itu aktif.',
    '  Matikan kembali (Proxy > Tidak ada) setelah selesai.',
    '',
    'ANDROID — Firefox (hanya browser ini, permanen)',
    '  1. Buka about:config',
    '  2. network.proxy.type = 1',
    `  3. network.proxy.http = 127.0.0.1   network.proxy.http_port = ${port}`,
    `  4. network.proxy.ssl = 127.0.0.1    network.proxy.ssl_port = ${port}`,
    '  5. network.proxy.no_proxies_on = localhost,127.0.0.1',
    '  6. network.proxy.allow_hijacking_localhost = false',
    '',
    'DESKTOP — Chrome/Chromium',
    `  chrome --proxy-server="http://${addr}" --proxy-bypass-list="localhost;127.0.0.1"`,
    '',
    'DESKTOP — setelan sistem',
    '  Linux/GNOME: Setelan > Jaringan > Proxy Jaringan > Manual, HTTP/HTTPS = ' + addr,
    '  Windows    : Setelan > Jaringan & Internet > Proxy > Manual > ' + addr,
    '',
    'ALTERNATIF: PAC (HTTPS otomatis langsung, lebih cepat)',
    `  http://${addr}/proxy.pac`,
    '  Android tidak mendukung PAC di semua versi; Firefox/desktop mendukung.',
  ];
}

async function proxyCmd(args = [], flags = {}) {
  const sub = String(args[0] || 'status').toLowerCase();
  const port = Number(flags['--port']) || Number(flags.port) || PROXY_PORT_DEFAULT;
  const addr = `127.0.0.1:${port}`;

  if (sub === 'guide' || sub === 'help') {
    console.log(proxyGuideLines(port).join('\n'));
    return 0;
  }

  if (sub === 'on' || sub === 'off') {
    // Tanpa root/adb, Android menolak menulis setelan global.
    const { execFileSync } = require('child_process');
    const value = sub === 'on' ? addr : ':0';
    try {
      execFileSync('settings', ['put', 'global', 'http_proxy', value], { stdio: 'pipe' });
      console.log(ok(`proxy sistem diatur ke ${value}`));
      console.log(dim('  berlaku setelah Wi-Fi diaktifkan ulang.'));
      return 0;
    } catch (e) {
      console.log(warn('tidak bisa mengubah proxy sistem otomatis.'));
      const reason = (e.stderr ? String(e.stderr) : e.message).trim().split('\n')[0];
      console.log(dim(`  alasan: ${reason}`));
      console.log(dim('  Termux tanpa root/adb tidak diizinkan menulis setelan Android.'));
      console.log('');
      console.log(proxyGuideLines(port).join('\n'));
      return 1;
    }
  }

  // status
  console.log(C.bold('proxy verifikasi'));
  console.log(`  alamat    : ${addr}`);
  console.log(`  PAC       : http://${addr}/proxy.pac`);
  const sock = await new Promise((resolve) => {
    const net = require('net');
    const c = net.connect({ host: '127.0.0.1', port }, () => { c.destroy(); resolve(true); });
    c.on('error', () => resolve(false));
    setTimeout(() => { try { c.destroy(); } catch { /* opsional */ } resolve(false); }, 700);
  });
  console.log(`  terpasang : ${sock ? ok('ya (proxy sedang berjalan)') : dim('belum berjalan')}`);
  if (!sock) {
    console.log(dim('  jalankan ctsolver start --local lebih dulu.'));
  }
  console.log('');
  console.log(proxyGuideLines(port).join('\n'));
  return 0;
}

module.exports = {
  proxy: proxyCmd,
  install: installCmd,
  installStatus: installStatusCmd,
  uninstall: uninstallCmd,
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
