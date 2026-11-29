'use strict';
/**
 * localmode.js — `ctsolver start --local [port]`
 *
 * Mode web SEPENUHNYA terpisah dari mode CLI:
 *   - tidak memakai lib/engine.js (mesin terminal)
 *   - tidak ada input di terminal
 *   - gambar captcha dikirim sebagai TILE ASLI dari Google
 *   - Chrome headless dipakai sebagai renderer token dan tetap STANDBY
 *     selama sesi (tidak buka-tutup per tugas), dimatikan saat quit.
 *
 * Server hanya mendengarkan 127.0.0.1 dengan token acak per proses.
 */

const ui = require('./ui');
const settings = require('./settings');
const account = require('./account');
const captchatypes = require('../captchatypes');
const { createLogger } = require('./log');
const { startServer } = require('../webapp/server');
const { WebSession } = require('../webapp/session');
const worker = require('../worker');
const { BrowserPool } = require('../browser');
const { ensureSession, login: doLogin, logout: doLogout } = require('../login');

const ok = ui.ok;
const dim = ui.dim;
const warn = ui.warn;

/** Parse `--local` / `--local 8080` / `--local=8080`. */
function parseLocal(args) {
  const i = args.findIndex((a) => a === '--local' || a.startsWith('--local='));
  // mode ekstensi default; --proxy mengembalikan mode proxy lama
  const mode = args.includes('--proxy') ? 'proxy' : 'ext';
  if (i < 0) return { enabled: false, port: null, mode };
  const a = args[i];
  if (a.includes('=')) {
    const p = Number(a.split('=')[1]);
    return { enabled: true, port: Number.isFinite(p) && p > 0 ? p : null, mode };
  }
  const next = args[i + 1];
  if (next && /^\d+$/.test(next)) return { enabled: true, port: Number(next), mode };
  return { enabled: true, port: null, mode };
}

/** Buang `--local [port]` dari daftar argumen. */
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
 * Jalankan mode web.
 * @param {{port:number|null, session:object, cfg:object}} opts
 */
async function runLocal({ port = null, session, cfg, mode = 'ext' }) {
  // Log ke terminal sekaligus ke ~/.ctsolver/logs/ctsolver-YYYY-MM-DD.log
  const log = createLogger({ echo: true });
  const L = log.child('boot');
  L.info('mode web dimulai', { mode, port: port || 'auto' });

  let currentSession = session;
  let stopping = false;
  let server = null;

  const configured = settings.all();
  const pool = new BrowserPool({
    chrome: configured.browser,
    port: configured.cdpPort,
    maxTokens: configured.maxTokens,
    rssLimitMb: configured.rssLimitMb,
    idleMs: configured.idleMs,
  });

  // Chrome disiapkan sekali dan tetap standby selama sesi web.
  const warmChrome = async () => {
    try {
      await pool.acquire();
      return true;
    } catch (e) {
      console.error(warn(`  chrome gagal disiapkan: ${e.message}`));
      return false;
    }
  };

  const web = new WebSession({
    pool,
    log,
    solveMode: mode,
    cfg: () => settings.all(),
    onUpdate: () => { /* UI memakai polling; hook tersedia bila perlu */ },
  });
  web.setSession(currentSession);

  // ---------------- aksi untuk server ------------------------------------
  const actions = {
    quit: async (exitCode = 0) => {
      if (stopping) return;
      stopping = true;
      process.stdout.write('\n');
      console.log(dim('  keluar dari mode web...'));
      await new Promise((r) => setTimeout(r, 180));
      try { await web.shutdown(); } catch { /* opsional */ }
      try { await pool.shutdown(); } catch { /* opsional */ }
      try { if (server) await server.close(); } catch { /* opsional */ }
      process.exit(exitCode);
    },

    getSettings: () => {
      const cur = settings.all();
      const accs = account.list();
      return {
        ...cur,
        type: cur.type || '',
        sound: cur.sound !== '0' && cur.sound !== false,
        vibrate: cur.vibrate !== '0' && cur.vibrate !== false,
        includeFuncaptcha: cur.includeFuncaptcha !== '0' && cur.includeFuncaptcha !== false,
        dark: cur.dark !== '0' && cur.dark !== false,
        accountLabel: currentSession ? `${currentSession.username} (#${currentSession.uid})` : '—',
        accounts: accs.map((a) => ({
          ...a,
          active: !!(currentSession && a.username === currentSession.username),
        })),
      };
    },

    setSettings: (body) => {
      const map = {
        type: 'type',
        sound: 'sound',
        vibrate: 'vibrate',
        includeFuncaptcha: 'includeFuncaptcha',
        dark: 'dark',
        extMode: 'extMode',
        priority: 'priority',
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
        } catch { /* lewati */ }
      }
      // Prioritas disimpan di server (/ct/priority), bukan hanya di config.
      if (applied.priority !== undefined && currentSession) {
        worker.updateWorkerPriority(currentSession, String(applied.priority))
          .then((r) => { if (r.status !== 200) console.error(warn(`  prioritas gagal: HTTP ${r.status}`)); })
          .catch((e) => console.error(warn(`  prioritas gagal: ${e.message}`)));
      }
      return { ok: true, applied };
    },

    setType: (type) => {
      try {
        settings.set('type', type || '');
        return { ok: true, type: type || null };
      } catch (e) {
        return { error: e.message };
      }
    },

    logClient: (entry) => {
      try {
        const e = entry || {};
        const lvl = ['debug', 'info', 'warn', 'error'].includes(e.level) ? e.level : 'info';
        log[lvl]('ui', String(e.msg || '').slice(0, 400), e.data || undefined);
      } catch { /* opsional */ }
      return { ok: true };
    },

    chromeStatus: () => {
      if (mode === 'ext') return { alive: false, disabled: true, mode: 'ext' };
      const st = pool.status();
      return { alive: st.alive, pid: st.pid || null, rssMb: st.rssMb };
    },

    listAccounts: () => account.list(),

    login: async ({ account: name }) => {
      try {
        const cred = account.resolveWorker({ name });
        const s = await doLogin(cred.username, cred.password);
        currentSession = s;
        web.setSession(s);
        return { ok: true, username: s.username, uid: s.uid };
      } catch (e) {
        return { error: e.message };
      }
    },

    logout: async () => {
      try {
        web.stop();
        if (currentSession) await doLogout(currentSession);
        currentSession = null;
        web.setSession(null);
        return { ok: true };
      } catch (e) {
        return { error: e.message };
      }
    },
  };

  // ---------------- server ------------------------------------------------
  try {
    server = await startServer({ web, port: port || 8080, allowBump: port == null, actions });
  } catch (e) {
    if (e.code === 'EADDRINUSE') {
      console.error(`port ${port || 8080} sudah dipakai.`);
      console.error('  pilih port lain: ctsolver start --local 8081');
      try { await pool.shutdown(); } catch { /* opsional */ }
      process.exitCode = 1;
      return;
    }
    throw e;
  }

  if (typeof web.setPanelBase === 'function') {
    web.setPanelBase(server.url);
  }

  // ---------------- startup info -----------------------------------------
  console.log('');
  console.log(`  ${ok('mode web aktif')}  ${ui.bold(server.url)}`);
  console.log(dim(`  port ${server.port} · hanya 127.0.0.1`));
  console.log(dim(`  log: ${log.file}`));
  if (mode === 'ext') {
    console.log(dim('  mode ekstensi · tanpa proxy, tanpa Chrome headless'));
    console.log(dim('  muat folder extension/ lewat "Load unpacked" di browser Anda'));
  } else {
    console.log(dim('  Chrome standby untuk captcha · dimatikan saat Quit / Ctrl+C'));
  }
  console.log('');

  // Mode ekstensi tidak memakai Chrome headless sama sekali.
  if (mode !== 'ext') {
    warmChrome().then((okc) => {
      if (okc) console.log(dim('  chrome siap (standby)'));
    });
  }

  // ---------------- keluar bersih ----------------------------------------
  let sig = 0;
  const onSig = async () => {
    sig += 1;
    if (sig > 1) {
      try { await pool.shutdown(); } catch { /* opsional */ }
      process.exit(1);
    }
    console.log(warn('\n  menghentikan... (Ctrl+C lagi untuk paksa)'));
    await actions.quit(0);
  };
  const onFatal = async (label, err) => {
    console.error(warn(`\n  ${label}: ${err && err.stack ? err.stack : err}`));
    await actions.quit(1);
  };
  process.on('SIGINT', onSig);
  process.on('SIGTERM', onSig);
  process.on('uncaughtException', (err) => { onFatal('uncaughtException', err); });
  process.on('unhandledRejection', (err) => { onFatal('unhandledRejection', err); });

  // tetap hidup selama server terbuka
  await new Promise(() => { /* menunggu sinyal / quit dari UI */ });
}

module.exports = { runLocal, parseLocal, stripLocal };
