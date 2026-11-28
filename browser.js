'use strict';
/**
 * browser.js — lifecycle browser captcha.
 *
 * Angka dari pengukuran (analysis/logs):
 *   cold start CDP      : ~1.7-2.0 s
 *   token (warm)        : ~3.0-5.0 s
 *   RSS standby         : ~400 MB (6 proses)
 *   RSS setelah 15 load : ~590 MB (+16.5%, tidak meledak)
 *
 * Keputusan desain:
 *   - browser = PROSES TERPISAH (detached), bukan child yang menahan CLI
 *   - state disimpan di .browser-state.json -> standby antar-invokasi
 *   - recycle setelah MAX_TOKENS atau RSS > RSS_LIMIT_MB
 *   - idle-reap otomatis (opportunistic saat CLI dipanggil + opsi daemon)
 *   - health-check sebelum dipakai; relaunch bila mati
 *
 * Ini menghindari dua ekstrem: buka-tutup tiap tugas (lambat) dan
 * hidup 24/7 tanpa batas (OOM).
 */

const { spawn } = require('child_process');
const fs = require('fs');
const http = require('http');
const path = require('path');
const paths = require('./lib/paths');

// Prioritas: CT_CHROME -> BROWSER_FOR_CAPTCHATYPERS (VPS) -> default lokal
const CHROME = process.env.CT_CHROME
  || process.env.BROWSER_FOR_CAPTCHATYPERS
  || '/root/.browser/chrome-headless-shell';
const PORT = Number(process.env.CT_CDP_PORT || 9500);
const PROFILE = process.env.CT_BROWSER_PROFILE || paths.FILES.profile;
const WEB_PORT = Number(process.env.CT_WEB_PORT || 9501);

// Semua host diarahkan ke server lokal KECUALI host Google (agar api.js asli dimuat).
// Origin halaman tetap sama dengan page_url captcha, persis seperti WebView APK.
const GOOGLE_HOSTS = [
  'www.google.com', 'www.gstatic.com', 'www.recaptcha.net', 'recaptcha.net',
  'apis.google.com', 'fonts.googleapis.com', 'fonts.gstatic.com',
  'content.googleapis.com', 'ssl.gstatic.com',
];
const RESOLVER_RULES =
  `MAP * 127.0.0.1:${WEB_PORT}, ` + GOOGLE_HOSTS.map((h) => `EXCLUDE ${h}`).join(', ');
const STATE_FILE = paths.FILES.browserState;

const MAX_TOKENS = Number(process.env.CT_BROWSER_MAX_TOKENS || 40);
const RSS_LIMIT_MB = Number(process.env.CT_BROWSER_RSS_LIMIT_MB || 750);
const IDLE_MS = Number(process.env.CT_BROWSER_IDLE_MS || 10 * 60 * 1000);

/** Cache Chrome --version agar tidak memanggil proses tiap kali. */
let cachedVersion = null;
function chromeVersion(bin) {
  if (cachedVersion) return cachedVersion;
  try {
    const { execFileSync } = require('child_process');
    const outv = execFileSync(bin, ['--version'], { encoding: 'utf8', timeout: 10000 }).trim();
    const m = /(\d+)\.(\d+)\.(\d+)\.(\d+)/.exec(outv);
    if (m) {
      cachedVersion = m[0];
      return cachedVersion;
    }
  } catch { /* abaikan */ }
  return '120.0.0.0';
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// --- state -----------------------------------------------------------------

const LEGACY_STATE_FILE = path.join(__dirname, '.browser-state.json');

/** Pindahkan state lama (di samping kode) ke direktori data. */
function migrateLegacyState() {
  try {
    if (fs.existsSync(STATE_FILE)) return;
    if (!fs.existsSync(LEGACY_STATE_FILE)) return;
    paths.writeJson(STATE_FILE, JSON.parse(fs.readFileSync(LEGACY_STATE_FILE, 'utf8')));
    try { fs.unlinkSync(LEGACY_STATE_FILE); } catch { /* biarkan */ }
  } catch { /* best-effort */ }
}

function readState() {
  migrateLegacyState();
  return paths.readJson(STATE_FILE) || {};
}

function writeState(s) {
  paths.writeJson(STATE_FILE, s);
}

function patchState(patch) {
  writeState({ ...readState(), ...patch });
}

function pidAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// --- util ------------------------------------------------------------------

function httpGetJson(url, timeout = 3000) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { timeout }, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    });
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('timeout')));
  });
}

/** RSS total process tree (MB). */
function treeRssMb(rootPid) {
  let total = 0;
  let count = 0;
  let entries;
  try { entries = fs.readdirSync('/proc').filter((e) => /^\d+$/.test(e)); } catch { return { mb: 0, count: 0 }; }
  const children = new Map();
  for (const e of entries) {
    try {
      const stat = fs.readFileSync(`/proc/${e}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const rest = stat.slice(close + 2).split(' ');
      const ppid = Number(rest[1]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(Number(e));
    } catch {}
  }
  const stack = [rootPid];
  while (stack.length) {
    const p = stack.pop();
    try {
      const st = fs.readFileSync(`/proc/${p}/status`, 'utf8');
      const m = /VmRSS:\s+(\d+)\s+kB/.exec(st);
      if (m) { total += Number(m[1]) / 1024; count++; }
    } catch {}
    for (const c of children.get(p) || []) stack.push(c);
  }
  return { mb: Math.round(total), count };
}

// --- CDP -------------------------------------------------------------------

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }

  static async connect(url, timeoutMs = 10000) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('CDP connect timeout')), timeoutMs);
      ws.onopen = () => { clearTimeout(t); res(); };
      ws.onerror = () => { clearTimeout(t); rej(new Error('CDP connect error')); };
    });
    const c = new CDP(ws);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && c.pending.has(m.id)) {
        const p = c.pending.get(m.id);
        c.pending.delete(m.id);
        m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
      } else if (m.method && c.onEvent) {
        Promise.resolve(c.onEvent(m.method, m.params)).catch(() => {});
      }
    };
    ws.onclose = () => { c.closed = true; };
    return c;
  }

  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new Error('CDP tertutup'));
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  async evaluate(expression, { awaitPromise = true } = {}) {
    const r = await this.send('Runtime.evaluate', { expression, awaitPromise, returnByValue: true });
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('JS: ' + (d.exception?.description || d.text || 'unknown'));
    }
    return r.result ? r.result.value : undefined;
  }

  close() { try { this.ws.close(); } catch {} this.closed = true; }
}

// --- pool ------------------------------------------------------------------

class BrowserPool {
  constructor(opts = {}) {
    this.port = opts.port || PORT;
    this.profile = opts.profile || PROFILE;
    this.chrome = opts.chrome || CHROME;
    this.maxTokens = opts.maxTokens || MAX_TOKENS;
    this.rssLimitMb = opts.rssLimitMb || RSS_LIMIT_MB;
    this.idleMs = opts.idleMs || IDLE_MS;
    this.cdp = null;
    this.pid = null;
  }

  /** Versi Chrome terpasang; dipakai untuk Resource-Metadata noise. */
  get version() {
    return chromeVersion(this.chrome);
  }

  /** Browser (dari state file) hidup dan CDP menjawab? */
  async isHealthy() {
    const st = readState();
    if (!st.pid || !pidAlive(st.pid)) return false;
    try {
      const v = await httpGetJson(`http://127.0.0.1:${st.port || this.port}/json/version`, 1500);
      return !!v.webSocketDebuggerUrl;
    } catch { return false; }
  }

  /** Alasan recycle, atau null. */
  async recycleReason() {
    const st = readState();
    if ((st.tokens || 0) >= this.maxTokens) return `max-tokens(${st.tokens})`;
    if (st.pid && pidAlive(st.pid)) {
      const { mb } = treeRssMb(st.pid);
      if (mb > this.rssLimitMb) return `rss-${mb}mb`;
    }
    return null;
  }

  /** Launch detached; CLI tidak menunggu proses browser. */
  async launch({ userAgent } = {}) {
    fs.rmSync(this.profile, { recursive: true, force: true });
    const args = [
      '--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
      '--disable-background-networking', '--disable-sync',
      '--no-first-run', '--no-default-browser-check',
      '--js-flags=--max-old-space-size=256',
      `--remote-debugging-port=${this.port}`,
      `--user-data-dir=${this.profile}`,
      `--host-resolver-rules=${RESOLVER_RULES}`,
      '--ignore-certificate-errors',
      // kurangi jejak otomasi yang bisa membuat reCAPTCHA menolak
      '--disable-blink-features=AutomationControlled',
      '--lang=en-US',
      '--window-size=420,720',
      'about:blank',
    ];
    // UA diberikan per-captcha lewat CDP; hanya set saat launch bila tersedia
    if (userAgent) args.push(`--user-agent=${userAgent}`);

    const proc = spawn(this.chrome, args, {
      detached: true,
      stdio: 'ignore',
    });
    proc.unref();
    this.pid = proc.pid;

    writeState({
      pid: proc.pid,
      port: this.port,
      tokens: 0,
      startedAt: Date.now(),
      lastUsed: Date.now(),
      userAgent: userAgent || null,
    });

    let target = null;
    for (let i = 0; i < 120; i++) {
      try {
        const list = await httpGetJson(`http://127.0.0.1:${this.port}/json/list`, 1000);
        target = list.find((t) => t.type === 'page');
        if (target) break;
      } catch {}
      await wait(100);
    }
    if (!target) {
      this.killHard(proc.pid);
      throw new Error('chrome gagal start (CDP tidak menjawab)');
    }

    this.cdp = await CDP.connect(target.webSocketDebuggerUrl);
    await this.cdp.send('Runtime.enable');
    await this.cdp.send('Page.enable');
    await this.cdp.send('Network.enable');
    return this.cdp;
  }

  /** Ambil CDP siap pakai; recycle/relaunch bila perlu. */
  async acquire({ userAgent } = {}) {
    const reason = await this.recycleReason();
    if (reason) {
      await this.shutdown();
    }

    if (await this.isHealthy()) {
      const st = readState();
      try {
        if (!this.cdp || this.cdp.closed) {
          const list = await httpGetJson(`http://127.0.0.1:${st.port}/json/list`, 2000);
          const target = list.find((t) => t.type === 'page');
          if (!target) throw new Error('no page target');
          this.cdp = await CDP.connect(target.webSocketDebuggerUrl);
          await this.cdp.send('Runtime.enable');
          await this.cdp.send('Page.enable');
          await this.cdp.send('Network.enable');
        }
        await this.cdp.evaluate('1');
        this.touch();
        return this.cdp;
      } catch {
        await this.shutdown();
      }
    }

    const cdp = await this.launch({ userAgent });
    this.touch();
    return cdp;
  }

  noteToken() {
    const st = readState();
    patchState({ tokens: (st.tokens || 0) + 1, lastUsed: Date.now() });
  }

  touch() {
    patchState({ lastUsed: Date.now() });
  }

  killHard(pid) {
    try { process.kill(-pid, 'SIGKILL'); } catch {}
    try { process.kill(pid, 'SIGKILL'); } catch {}
  }

  /** Tutup koneksi CDP saja; browser tetap hidup (standby). */
  disconnect() {
    if (this.cdp) { this.cdp.close(); this.cdp = null; }
  }

  /** Matikan browser + hapus state. */
  async shutdown() {
    const st = readState();
    if (this.cdp) { this.cdp.close(); this.cdp = null; }
    // bunuh seluruh process group bila masih hidup
    if (st.pid && pidAlive(st.pid)) this.killHard(st.pid);
    // bersihkan profil agar tidak menumpuk di /tmp
    try { fs.rmSync(this.profile, { recursive: true, force: true }); } catch { /* opsional */ }
    writeState({});
    await wait(120);
  }

  /** Reap bila idle terlalu lama. Dipanggil opportunistic tiap CLI command. */
  async reapIfIdle() {
    const st = readState();
    if (!st.pid || !pidAlive(st.pid)) return false;
    if (!st.lastUsed) return false;
    if (Date.now() - st.lastUsed < this.idleMs) return false;
    await this.shutdown();
    return true;
  }

  status() {
    const st = readState();
    const alive = pidAlive(st.pid);
    const rss = alive ? treeRssMb(st.pid) : { mb: 0, count: 0 };
    return {
      alive,
      pid: st.pid || null,
      tokens: st.tokens || 0,
      maxTokens: this.maxTokens,
      rssMb: rss.mb,
      processes: rss.count,
      rssLimitMb: this.rssLimitMb,
      idleMs: this.idleMs,
      idleLeftMs: st.lastUsed ? Math.max(0, IDLE_MS - (Date.now() - st.lastUsed)) : 0,
    };
  }
}

module.exports = {
  BrowserPool, CDP, treeRssMb, wait, CHROME, PORT, WEB_PORT, STATE_FILE,
  MAX_TOKENS, RSS_LIMIT_MB, IDLE_MS, RESOLVER_RULES,
};
