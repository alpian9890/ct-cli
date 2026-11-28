'use strict';
/**
 * localmode.js — `ctsolver start --local [port]`
 *
 * Menjalankan mesin tugas yang sama seperti mode terminal, tetapi interaksi
 * dilakukan lewat browser (http://localhost:port). Berguna karena gambar
 * captcha jauh lebih jelas di UI daripada di terminal.
 *
 * Server hanya mendengarkan 127.0.0.1 dan memakai token acak per proses.
 */

const ui = require('./ui');
const settings = require('./settings');
const account = require('./account');
const { Engine } = require('./engine');
const { startServer } = require('../webapp/server');
const worker = require('../worker');
const { ensureSession } = require('../login');

const ok = ui.ok;
const warn = ui.warn;
const dim = ui.dim;

/**
 * Parse argumen --local.
 * @returns {{enabled:boolean, port:number|null}}
 */
function parseLocal(args) {
  const i = args.findIndex((a) => a === '--local' || a.startsWith('--local='));
  if (i < 0) return { enabled: false, port: null };

  const a = args[i];
  if (a.includes('=')) {
    const p = Number(a.split('=')[1]);
    return { enabled: true, port: Number.isFinite(p) && p > 0 ? p : null };
  }
  // --local 8080
  const next = args[i + 1];
  if (next && /^\d+$/.test(next)) return { enabled: true, port: Number(next) };
  return { enabled: true, port: null };
}

/** Buang argumen --local [port] dari daftar. */
function stripLocal(args) {
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--local' || a.startsWith('--local=')) {
      if (a === '--local' && args[i + 1] && /^\d+$/.test(args[i + 1])) i += 1;
      continue;
    }
    out.push(a);
  }
  return out;
}

/**
 * Jalankan mode lokal.
 * @param {{port:number|null, session:object, pool:object, cfg:object}} opts
 */
let _poolRef = null;

async function closePoolSafe() {
  try { if (_poolRef) await _poolRef.shutdown(); } catch { /* opsional */ }
}

async function runLocal({ port = null, session, pool, cfg }) {
  _poolRef = pool;
  const engine = new Engine({ session, pool, cfg });
  let server = null;
  let stopping = false;

  // ---- aksi yang dipanggil server ----------------------------------------
  const actions = {
    quit: async () => {
      if (stopping) return;
      stopping = true;
      process.stdout.write('\n');
      console.log(dim('  keluar dari mode lokal...'));
      // beri waktu singkat agar respons HTTP terkirim lebih dulu
      await new Promise((r) => setTimeout(r, 200));
      try { await engine.stop(); } catch { /* opsional */ }
      try { await pool.shutdown(); } catch { /* opsional */ }
      try { if (server) server.close(); } catch { /* opsional */ }
      // proses harus benar-benar berakhir walau ada handle menggantung
      process.exit(0);
    },

    getSettings: () => {
      const cur = settings.all();
      const accs = account.list();
      return {
        ...cur,
        type: cur.type || '',
        sound: cur.sound !== false,
        vibrate: cur.vibrate !== false,
        includeFuncaptcha: cur.includeFuncaptcha !== false,
        dark: cur.dark !== false,
        accountLabel: session.username
          ? `${session.username} (#${session.uid})` : '—',
        skipsLeft: engine.skipsLeft != null ? engine.skipsLeft : null,
        accounts: accs.map((a) => ({
          ...a,
          active: a.username === session.username,
        })),
        types: require('../captchatypes').table(),
      };
    },

    setSettings: (body) => {
      const map = {
        type: 'type',
        sound: 'sound',
        vibrate: 'vibrate',
        includeFuncaptcha: 'includeFuncaptcha',
        dark: 'dark',
        idleMs: 'idleMs',
        retryDelayMs: 'retryDelayMs',
      };
      const applied = {};
      for (const [k, key] of Object.entries(map)) {
        if (body[k] === undefined) continue;
        try {
          const v = body[k] === null ? '' : body[k];
          settings.set(key, typeof v === 'boolean' ? (v ? '1' : '0') : v);
          applied[key] = v;
        } catch { /* lewati nilai tidak valid */ }
      }
      // terapkan ke engine yang sedang berjalan
      engine.cfg.retryDelayMs = settings.get('retryDelayMs');
      engine.cfg.type = settings.get('type') || null;
      return { ok: true, applied };
    },

    setType: (type) => {
      try {
        settings.set('type', type || '');
        engine.cfg.type = type || null;
        return { ok: true, type: type || null };
      } catch (e) {
        return { error: e.message };
      }
    },

    listAccounts: () => account.list(),

    login: async ({ account: name }) => {
      try {
        const cred = account.resolveWorker({ name });
        const s = await require('../login').login(cred.username, cred.password);
        engine.session = s;
        Object.assign(session, s);
        return { ok: true, username: s.username, uid: s.uid };
      } catch (e) {
        return { error: e.message };
      }
    },

    logout: async () => {
      try {
        await require('../login').logout(session);
        return { ok: true };
      } catch (e) {
        return { error: e.message };
      }
    },
  };

  try {
    server = await startServer({
      engine,
      port: port || 8080,
      session,
      actions,
    });
  } catch (e) {
    if (e.code === 'EADDRINUSE') {
      console.error(`port ${port || 8080} sudah dipakai.`);
      console.error('  pilih port lain: ctsolver start --local 8081');
      console.error('  atau hentikan proses yang memakai port itu.');
      await closePoolSafe();
      process.exitCode = 1;
      return;
    }
    throw e;
  }

  // ---- info terminal -----------------------------------------------------
  console.log('');
  console.log(`  ${ok('mode lokal aktif')}  ${ui.bold(server.url)}`);
  console.log(dim(`  port ${server.port} · hanya 127.0.0.1 · token ${server.token.slice(0, 8)}…`));
  console.log(dim('  Ctrl+C untuk keluar · tombol Quit di UI juga menutup server'));
  console.log('');

  // ---- keluar bersih -----------------------------------------------------
  let sigint = 0;
  const onSig = async () => {
    sigint += 1;
    if (sigint > 1) {
      try { await engine.shutdown(); } catch { /* opsional */ }
      process.exit(1);
    }
    console.log(warn('\n  menghentikan... (Ctrl+C lagi untuk paksa)'));
    await actions.quit();
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);

  // biarkan proses hidup selama server terbuka
  await new Promise(() => { /* menunggu sinyal / quit dari UI */ });
}

module.exports = { runLocal, parseLocal, stripLocal };
