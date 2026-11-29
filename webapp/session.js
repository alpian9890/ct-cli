'use strict';
/**
 * webapp/session.js — lapisan captcha untuk mode WEB (terpisah dari CLI).
 *
 * Berbeda dari mode CLI:
 *   - gambar dikirim sebagai TILE ASLI dari Google (bukan screenshot),
 *     sehingga tajam di layar besar;
 *   - Chrome tetap STANDBY selama sesi (buka sekali, dipakai berulang),
 *     hanya dimatikan saat quit/exit atau idle lama;
 *   - tidak memakai lib/engine.js, tidak ada input terminal.
 *
 * Klik kotak/verify tetap dijalankan di dalam halaman captcha (Chrome),
 * karena token reCAPTCHA terikat pada origin page_url.
 */

const captcha = require('../captcha');
const worker = require('../worker');
const captchaTypes = require('../captchatypes');
const { createLiveHub } = require('../lib/liveproxy');

class WebSession {
  /**
   * @param {{pool:object, cfg:function|object}} opts
   */
  constructor({ pool, cfg, onUpdate, solveMode = 'ext', log = null }) {
    this.pool = pool;
    this.cfg = cfg;
    // Logger terpusat (terminal + berkas). Bila tidak ada, pakai no-op.
    this.log = log || require('../lib/log').noopLogger();
    this.L = {
      task: this.log.child('task'),
      ext: this.log.child('ext'),
      prio: this.log.child('prio'),
      ui: this.log.child('ui'),
    };
    this.solveMode = solveMode === 'proxy' ? 'proxy' : 'ext';
    this.onUpdate = onUpdate || (() => {});

    this.session = null;      // sesi login worker
    this.running = false;
    this.status = 'idle';     // idle | waiting | solving | stopped | error
    this.waitStartedAt = null;
    this.taskStartedAt = null;

    this.current = null;      // payload captcha
    this.currentType = null;
    this.currentInfo = null;

    this.round = null;        // { prompt, grid, tiles[], button, isFinal, roundId }
    this.roundSeq = 0;

    this.stopAfterTask = false;   // berhenti setelah tugas aktif selesai (tanpa skip)
    this.stats = { submitted: 0, skipped: 0, round: 0 };
    this.lastError = null;

    this._panelBase = '';          // URL panel (untuk tautan kembali)
    this._ext = null;              // tugas aktif mode ekstensi
    this._hub = null;              // server proxy persisten
    this._live = null;             // tugas live aktif (mode 1:1)
    this._captchaSession = null;   // sesi bukaCaptcha() aktif
    this._onFrame = null;          // callback frame JPEG (ke UI)
    this._casting = false;
    this._cmd = null;
    this._cmdWaiter = null;
    this._loop = null;
    this._loopGen = 0;
    this._stop = false;
  }

  /** URL panel UI, dipakai halaman verifikasi untuk kembali. */
  setPanelBase(url) {
    this._panelBase = String(url || '');
  }

  setSession(session) {
    this.session = session;
    // sesi baru -> perlu didaftarkan ulang sebagai worker app
    this._registered = false;
  }

  /**
   * Daftarkan pengirim frame (WebSocket). Dipanggil sekali oleh server.
   * @param {(buf:Buffer)=>void} fn
   */
  setFrameSink(fn) {
    this._onFrame = fn;
  }

  snapshot() {
    return {
      status: this.status,
      running: this.running,
      waitStartedAt: this.waitStartedAt,
      taskStartedAt: this.taskStartedAt,
      solveMode: this.solveMode,
      stopAfterTask: this.stopAfterTask,
      ext: this._ext ? { ...this._ext } : null,
      stats: { ...this.stats },
      lastError: this.lastError,
      session: this.session
        ? { uid: this.session.uid, username: this.session.username }
        : null,
      live: this._live ? {
        url: this._live.url,
        pacUrl: this._live.pacUrl,
        host: this._live.host,
        port: this._live.port,
        probe: this._live.probe,
        seen: this._live.seen,
        ready: this._live.ready,
        state: this._live.state,
      } : null,
      current: this.current ? {
        pageUrl: this.current.page_url,
        type: this.currentType,
        label: this.currentInfo ? this.currentInfo.label : null,
        prompt: this.round ? this.round.prompt : null,
        grid: this.round
          ? { n: this.round.grid.n, rows: this.round.grid.rows, cols: this.round.grid.cols }
          : null,
        button: this.round ? this.round.button : null,
        isFinal: this.round ? this.round.isFinal : false,
        roundSeq: this.roundSeq,
        feedback: this.round ? this.round.feedback : null,
      } : null,
    };
  }

  _emit() {
    try { this.onUpdate(this.snapshot()); } catch { /* opsional */ }
  }

  start() {
    if (this.running) return { ok: false, error: 'sudah berjalan' };
    if (!this.session) return { ok: false, error: 'belum login' };
    this.running = true;
    // Wajib: tandai sesi sebagai worker app, kalau tidak server menolak
    // dengan "use worker app or you'll get banned - no user".
    if (this.session && !this._registered) {
      this._registered = true;
      worker.updateUserStatus(this.session, 'react app started', false).catch(() => {});
    }
    this._stop = false;
    this.status = 'waiting';
    this.waitStartedAt = Date.now();
    this.lastError = null;
    this.L.task.info('sesi dimulai', { solveMode: this.solveMode });
    this._emit();

    const prev = this._loop;
    const gen = ++this._loopGen;
    this._loop = (async () => {
      if (prev) { try { await prev; } catch { /* opsional */ } }
      if (this._stop || gen !== this._loopGen) return;
      await this._run(gen);
    })().catch((e) => {
      if (gen !== this._loopGen) return;
      this.status = 'error';
      this.lastError = e.message;
      this.running = false;
      this._emit();
    });
    return { ok: true };
  }

  /**
   * Berhenti meminta tugas SETELAH tugas yang sedang dikerjakan selesai.
   * Berbeda dari skip: tugas aktif tetap diselesaikan dan dikirim.
   */
  setStopAfter(value) {
    // Flag ini hanya berlaku untuk tugas yang sedang/berikutnya: tugas tetap
    // dikerjakan sampai selesai, lalu berhenti. Tidak pernah men-skip.
    this.stopAfterTask = !!value;
    this._emit();
    return { ok: true, stopAfterTask: this.stopAfterTask };
  }

  stop() {
    this.L.task.info('sesi dihentikan', { status: this.status });
    this._stop = true;
    this._loopGen += 1;
    this.running = false;
    this.status = 'stopped';
    this.waitStartedAt = null;
    this.taskStartedAt = null;
    // Jangan tinggalkan tugas lama di layar setelah berhenti.
    this.current = null;
    this._ext = null;
    this._live = null;
    this.round = null;
    this.stopAfterTask = false;
    this.command({ type: 'stop' });
    if (this._hub) {
      try { this._hub.clearTask(); } catch { /* opsional */ }
    }
    this._emit();
    return { ok: true };
  }

  /** Hentikan sesi dan tutup proxy persisten + sesi browser aktif. */
  async shutdown() {
    this.stop();
    if (this._loop) {
      try { await Promise.race([this._loop, new Promise((r) => setTimeout(r, 1500))]); } catch { /* opsional */ }
    }
    if (this._captchaSession) {
      try { await this._captchaSession.close(); } catch { /* opsional */ }
      this._captchaSession = null;
    }
    if (this._hub) {
      try { await this._hub.stop(); } catch { /* opsional */ }
      this._hub = null;
    }
  }

  /** Klik pada koordinat (CSS px) di viewport widget asli. */
  async tap(x, y) {
    if (!this._captchaSession) return { ok: false, error: 'tidak ada captcha aktif' };
    return this._captchaSession.tap(x, y);
  }

  /** Ketik teks ke widget (mis. jawaban audio). */
  async typeText(text) {
    if (!this._captchaSession) return { ok: false, error: 'tidak ada captcha aktif' };
    return this._captchaSession.typeText(text);
  }

  /** Tekan tombol khusus. */
  async key(name) {
    if (!this._captchaSession) return { ok: false, error: 'tidak ada captcha aktif' };
    return this._captchaSession.key(name);
  }

  /** Perintah dari UI: answer / skip / reload / reclick */
  command(cmd) {
    this._cmd = cmd;
    if (this._cmdWaiter) {
      const w = this._cmdWaiter;
      this._cmdWaiter = null;
      w(this._cmd);
      this._cmd = null;
    }
    return { ok: true };
  }

  _takeCommand(timeoutMs) {
    if (this._cmd) {
      const c = this._cmd;
      this._cmd = null;
      return Promise.resolve(c);
    }
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        this._cmdWaiter = null;
        resolve(null);
      }, timeoutMs);
      this._cmdWaiter = (cmd) => { clearTimeout(t); resolve(cmd); };
    });
  }

  async _run(gen) {
    // Prioritas worker disimpan di server; kirim sekali di awal agar tugas
    // diprioritaskan sesuai setting (perilaku sama dengan APK /ct/priority).
    try {
      const pr = String((this.cfg() || {}).priority ?? '0');
      const r = await worker.updateWorkerPriority(this.session, pr);
      this.L.prio.info('prioritas dikirim ke server', { priority: pr, http: r.status });
      if (r.status !== 200) this.lastError = `prioritas gagal (HTTP ${r.status})`;
    } catch (e) {
      this.lastError = `prioritas gagal: ${e.message}`;
    }

    while (!this._stop && gen === this._loopGen) {
      const cfg = this.cfg() || {};
      const delay = cfg.retryDelayMs || 3000;
      const includeFuncaptcha = cfg.includeFuncaptcha !== '0' && cfg.includeFuncaptcha !== false;

      this.status = 'waiting';
      this.waitStartedAt = Date.now();
      this.current = null;
      this.round = null;
      this._emit();

      // tunggu tugas (retry 3000 ms seperti APK)
      let payload = null;
      let waitSince = Date.now();
      let lastBeat = 0;
      while (!this._stop && gen === this._loopGen) {
        const r = await worker.newCaptcha(this.session, 1, includeFuncaptcha);
        const c = r.data || {};
        if (c.br && c.page_url) {
          const detected = captchaTypes.detectType(c);
          if (cfg.type && detected !== cfg.type) {
            await worker.captchaSkipped(this.session, c);
            this.stats.skipped += 1;
            this._emit();
            await new Promise((res) => setTimeout(res, delay));
            continue;
          }
          payload = c;
          break;
        }
        // Denyut tunggu: catat tiap ~30 detik agar waktu tunggu panjang terlihat.
        const waited = Math.round((Date.now() - waitSince) / 1000);
        if (waited - lastBeat >= 30) {
          lastBeat = waited;
          let bodySnip = '';
          try { bodySnip = JSON.stringify(r.data || {}).slice(0, 140); } catch { /* opsional */ }
          this.L.task.info('menunggu tugas', {
            detik: waited,
            priority: String((this.cfg() || {}).priority ?? '0'),
            typeFilter: (this.cfg() || {}).type || 'semua',
            lastStatus: r.status,
            respon: bodySnip,
          });
        }
        await new Promise((res) => setTimeout(res, delay));
      }
      if (!payload || this._stop || gen !== this._loopGen) break;

      this.stats.round += 1;
      this.current = payload;
      this.currentType = captchaTypes.detectType(payload);
      this.currentInfo = captchaTypes.describe(this.currentType);
      this.L.task.info('tugas diterima', {
        round: this.stats.round,
        type: this.currentType,
        host: (() => { try { return new URL(payload.page_url).hostname; } catch { return payload.page_url; } })(),
        priority: String((this.cfg() || {}).priority ?? '0'),
        siteKey: String(payload.site_key || '').slice(0, 12),
      });
      this.status = 'solving';
      this.taskStartedAt = Date.now();
      this.waitStartedAt = null;
      this._emit();

      const res = await this._solve(payload);
      this.L.task.info('tugas selesai', {
        type: this.currentType,
        outcome: res.stopped ? 'stopped' : res.skipped ? 'skipped' : res.ok ? 'submitted' : 'gagal',
        http: res.status,
        skippedTotal: this.stats.skipped,
        solvedTotal: this.stats.submitted,
      });
      if (res.stopped || gen !== this._loopGen) {
        this.current = null;
        this.round = null;
        this.taskStartedAt = null;
        this._emit();
        break;
      }
      if (res.skipped) this.stats.skipped += 1;
      else if (res.ok) this.stats.submitted += 1;

      this.current = null;
      this.round = null;
      this.taskStartedAt = null;

      // Tombol "Stop setelah tugas ini": tugas sudah selesai (tidak di-skip),
      // sekarang berhenti meminta tugas baru.
      if (this.stopAfterTask) {
        this.stopAfterTask = false;
        this.running = false;
        this.status = 'stopped';
        this.waitStartedAt = null;
        this._stop = true;
        this._emit();
        break;
      }

      this._emit();
    }

    // Bersihkan sisa tampilan tugas; tidak boleh ada "tugas basi" di UI.
    this.current = null;
    this.round = null;
    this.taskStartedAt = null;

    if (!this._stop && gen === this._loopGen) {
      this.status = 'stopped';
      this.running = false;
      this._emit();
    }
  }

  async _solve(c) {
    const type = this.currentType;
    const info = this.currentInfo;

    if (!captchaTypes.isSupported(type)) {
      await worker.captchaSkipped(this.session, c);
      return { skipped: true };
    }

    // Mode ekstensi: semua tipe (v2 & v3) dikerjakan di browser pengguna.
    if (this.solveMode === 'ext') {
      return this._solveExt(c, info);
    }

    // v3 (invisible): token otomatis tanpa interaksi -> Chrome headless.
    if (type === 'v3' || type === 'v3-enterprise') {
      return this._solveHeadless(c, info);
    }

    // v2: widget ASLI di browser pengguna pada origin asli (setara WebView APK).
    return this._solveLive(c, info);
  }

  /**
   * v2 — widget asli 1:1.
   * Proxy lokal menyajikan halaman pada origin page_url, sehingga reCAPTCHA
   * menerima origin yang sah dan merender widget aslinya. Pengguna mengklik
   * langsung di browser mereka; token dikirim balik lewat proxy.
   */
  async _solveLive(c, info) {
    let host;
    try { host = new URL(c.page_url).hostname; } catch {
      await worker.captchaSkipped(this.session, c);
      return { skipped: true };
    }

    let token = null;
    const actions = [];
    // Hub persisten: proxy hidup selama aplikasi berjalan, tugas didaftarkan
    // dan dilepas. Tidak ada jeda antar tugas, jadi browser tidak pernah
    // jatuh ke koneksi langsung (yang akan memuat situs asli).
    let hub;
    try {
      hub = await this._ensureHub();
    } catch (e) {
      this.lastError = e.message;
      await worker.captchaSkipped(this.session, c);
      return { skipped: true };
    }

    const task = hub.setTask({
      host,
      siteKey: c.site_key,
      size: info.widget || 'normal',
      prompt: 'Selesaikan verifikasi di bawah ini.',
      panelUrl: this._panelBase,
      onToken: (t) => { token = t; this.command({ type: 'token' }); },
      onAction: (a) => { actions.push(a); this.command({ type: 'action' }); },
      getState: () => ({
        prompt: 'Selesaikan verifikasi di bawah ini.',
        feedback: this.lastError || '',
        button: 'Lewati',
      }),
    });

    this._live = task;
    this._emit();

    try {
      const deadline = Date.now() + 300000;
      while (Date.now() < deadline) {
        if (this._stop) return { stopped: true };

        if (token) return await this._submit(c, token);

        const a = actions.shift();
        if (a === 'skip') {
          await worker.captchaSkipped(this.session, c);
          return { skipped: true };
        }

        const cmd = await this._takeCommand(700);
        if (!cmd) continue;
        if (cmd.type === 'stop') return { stopped: true };
        if (cmd.type === 'skip') {
          await worker.captchaSkipped(this.session, c);
          return { skipped: true };
        }
      }

      this.lastError = 'timeout';
      await worker.captchaSkipped(this.session, c);
      return { skipped: true };
    } finally {
      this._live = null;
      try { hub.clearTask(); } catch { /* opsional */ }
      this._emit();
    }
  }

  // ---------------------------------------------------------------------
  // Mode ekstensi (tanpa proxy, tanpa Chrome headless)
  // ---------------------------------------------------------------------

  /** Tugas aktif dalam bentuk yang dipakai ekstensi. */
  extTask() {
    if (!this._ext) return null;
    const e = this._ext;
    return {
      taskId: e.taskId,
      seq: e.seq,
      pageUrl: e.pageUrl,
      host: e.host,
      bareHost: e.bareHost,
      targetUrl: e.targetUrl,
      siteKey: e.siteKey,
      type: e.type,
      size: e.size,
      enterprise: e.enterprise,
      isV3: e.isV3,
      action: e.action || '',
      modePreference: e.modePreference,
      forceIframe: !!e.forceIframe,
      state: e.state,
      ready: e.ready,
    };
  }

  _extMatch(taskId) {
    // Wajib cocok persis: pesan tanpa taskId (mis. dari sesi lama) tidak boleh
    // mengenai tugas yang sedang aktif.
    return Boolean(taskId && this._ext && this._ext.taskId === taskId);
  }

  /** Ekstensi melaporkan widget sudah siap. */
  onExtReady(taskId, mode) {
    if (!this._ext || !this._extMatch(taskId)) {
      this.L.ext.warn('ready diabaikan (task tidak cocok)', { taskId, aktif: this._ext && this._ext.taskId });
      return { ok: false, error: 'task tidak cocok' };
    }
    this.L.ext.info('widget siap', { taskId, mode: mode || this._ext.modePreference });
    this._ext.ready = true;
    this._ext.state = 'siap';
    if (mode === 'popup' || mode === 'tab') this._ext.modePreference = mode;
    this._emit();
    return { ok: true };
  }

  /** Token dari ekstensi. */
  onExtToken(taskId, token) {
    if (!this._ext || !this._extMatch(taskId)) {
      this.L.ext.warn('token diabaikan (task tidak cocok)', { taskId, aktif: this._ext && this._ext.taskId });
      return { ok: false, error: 'task tidak cocok' };
    }
    if (typeof token !== 'string' || token.length < 20) {
      this.L.ext.warn('token tidak valid', { taskId, len: typeof token === 'string' ? token.length : -1 });
      return { ok: false, error: 'token tidak valid' };
    }
    this.L.ext.info('token diterima', { taskId, type: this._ext.type, len: token.length });
    this._ext.state = 'selesai';
    this.command({ type: 'ext_token', taskId: this._ext.taskId, token });
    return { ok: true };
  }

  /** Aksi dari ekstensi: skip / fallback. */
  onExtAction(taskId, type) {
    if (!this._ext || !this._extMatch(taskId)) return { ok: false, error: 'task tidak cocok' };
    this.command({ type: 'ext_action', taskId: this._ext.taskId, action: type });
    return { ok: true };
  }

  /** Error dari ekstensi. */
  onExtError(taskId, code, message) {
    if (!this._ext || !this._extMatch(taskId)) {
      this.L.ext.warn('error diabaikan (task tidak cocok)', { taskId, code, aktif: this._ext && this._ext.taskId });
      return { ok: false, error: 'task tidak cocok' };
    }
    this.L.ext.warn('error dari ekstensi', { taskId, code, message: String(message || '').slice(0, 200) });
    this._ext.error = { code, message };
    this._ext.state = 'error';
    this.command({ type: 'ext_error', taskId: this._ext.taskId, code, message });
    this._emit();
    return { ok: true };
  }

  /**
   * Kerjakan satu captcha lewat ekstensi browser.
   * v2: iframe di dashboard (Opsi A) -> fallback popup/tab (Opsi B).
   * v3: eksekusi otomatis di background tab.
   */
  async _solveExt(c, info) {
    let u;
    try { u = new URL(c.page_url); } catch {
      await worker.captchaSkipped(this.session, c);
      return { skipped: true };
    }

    const type = this.currentType;
    const isV3 = type === 'v3' || type === 'v3-enterprise';
    const taskId = require('crypto').randomBytes(6).toString('hex');

    // Mode awal dari Settings. Jika 'iframe', v3 juga dikerjakan di iframe
    // (forceIframe), bukan dipaksa membuka tab.
    let modeAwal = 'iframe';
    try {
      const c0 = this.cfg();
      if (c0.extMode === 'popup') modeAwal = 'popup';
      else if (c0.extMode === 'iframe') modeAwal = 'iframe';
      else modeAwal = c0.preferPopup === '1' ? 'popup' : 'iframe';
    } catch { /* pakai default */ }

    // Pra-cek DNS: domain mati (NXDOMAIN) tidak mungkin dikerjakan dan akan
    // memunculkan DNS_PROBE_FINISHED_NXDOMAIN di browser. Lewati lebih awal.
    try {
      await Promise.race([
        require('dns').promises.lookup(u.hostname),
        new Promise((_, rej) => setTimeout(() => rej(Object.assign(new Error('timeout'), { code: 'ETIMEDOUT' })), 2500)),
      ]);
    } catch (e) {
      const definitive = e && (e.code === 'ENOTFOUND' || e.code === 'EAI_NONAME');
      if (definitive) {
        this.lastError = `domain ${u.hostname} tidak ditemukan (NXDOMAIN)`;
        await worker.captchaSkipped(this.session, c);
        return { skipped: true };
      }
      // Gangguan DNS sementara: biarkan browser mencoba.
    }

    this._ext = {
      taskId,
      seq: this.stats.round,
      pageUrl: c.page_url,
      host: u.hostname,
      bareHost: u.hostname.replace(/^www\./, ''),
      // Pertahankan path asli page_url (bukan selalu "/") agar origin+path
      // semirip mungkin dengan yang dilihat reCAPTCHA sebenarnya.
      targetUrl: (() => {
        const t = new URL(c.page_url);
        t.searchParams.set('__ct_ext', '1');
        t.searchParams.set('task', taskId);
        // Konfigurasi dibawa di URL agar content script bisa membangun halaman
        // secara sinkron (tanpa menunggu IPC) dan situs asli tidak sempat
        // me-redirect tab.
        t.searchParams.set('k', c.site_key || '');
        t.searchParams.set('t', type);
        t.searchParams.set('s', info.widget || 'normal');
        t.searchParams.set('e', type.includes('enterprise') ? '1' : '0');
        t.searchParams.set('v3', isV3 ? '1' : '0');
        t.searchParams.set('a', c.action || c.v3_action || '');
        return t.toString();
      })(),
      siteKey: c.site_key,
      type,
      size: info.widget || 'normal',
      enterprise: type.includes('enterprise'),
      isV3,
      action: c.action || c.v3_action || '',
      forceIframe: modeAwal === 'iframe',
      retried: false,
      modePreference: modeAwal,
      state: 'menunggu',
      ready: false,
      error: null,
    };
    this.L.ext.info('tugas ekstensi dibuat', {
      taskId, type, mode: modeAwal, forceIframe: this._ext.forceIframe,
      host: this._ext.host, enterprise: this._ext.enterprise,
    });
    this._emit();

    const deadline = Date.now() + (isV3 ? 90000 : 300000);
    try {
      while (Date.now() < deadline) {
        if (this._stop) return { stopped: true };

        const cmd = await this._takeCommand(800);
        if (!cmd) continue;

        if (cmd.type === 'stop') return { stopped: true };
        if (cmd.type === 'skip') {
          await worker.captchaSkipped(this.session, c);
          return { skipped: true };
        }

        if (cmd.type === 'ext_token' && cmd.taskId === taskId) {
          return await this._submit(c, cmd.token);
        }

        if (cmd.type === 'ext_action' && cmd.taskId === taskId) {
          if (cmd.action === 'skip') {
            await worker.captchaSkipped(this.session, c);
            return { skipped: true };
          }
          if (cmd.action === 'fallback') {
            this.L.ext.info('pindah ke popup', { taskId });
            this._ext.modePreference = 'popup';
            this._ext.forceIframe = false;
            this._ext.ready = false;
            this._ext.state = 'fallback';
            this._emit();
            continue;
          }
          if (cmd.action === 'incognito') {
            this.L.ext.info('pindah ke incognito', { taskId });
            // Mode bersih: jendela incognito dengan storage terpisah.
            this._ext.modePreference = 'incognito';
            this._ext.forceIframe = false;
            this._ext.ready = false;
            this._ext.state = 'fallback';
            this._ext.error = null;
            this._emit();
            continue;
          }
          if (cmd.action === 'iframe-reset') {
            this.L.ext.info('pindah ke iframe', { taskId });
            this._ext.modePreference = 'iframe';
            this._ext.forceIframe = true;   // hormati pilihan pengguna utk v3
            this._ext.ready = false;
            this._emit();
            continue;
          }
        }

        if (cmd.type === 'ext_error' && cmd.taskId === taskId) {
          this.lastError = `${cmd.code}: ${cmd.message || ''}`.trim();

          // Error navigasi fatal: halaman target memang tidak bisa dimuat
          // (mis. DNS_PROBE_FINISHED_NXDOMAIN). Tidak ada captcha untuk
          // dikerjakan, jadi tugas dilewati dengan alasan yang jelas.
          const FATAL = [
            'net::ERR_NAME_NOT_RESOLVED', 'net::ERR_NAME_RESOLUTION_FAILED',
            'net::ERR_CONNECTION_REFUSED', 'net::ERR_CONNECTION_TIMED_OUT',
            'net::ERR_ADDRESS_UNREACHABLE', 'net::ERR_INTERNET_DISCONNECTED',
            'net::ERR_CONNECTION_RESET', 'net::ERR_CONNECTION_CLOSED',
          ];
          if (FATAL.some((f) => String(cmd.message || '').includes(f))) {
            this.lastError = 'domain target tidak dapat diakses (NXDOMAIN)';
            await worker.captchaSkipped(this.session, c);
            return { skipped: true };
          }

          // Petunjuk yang bisa ditindaklanjuti pengguna.
          const HINT = {
            'script-error': 'api.js diblokir (cek tracker/ad blocker browser untuk google.com)',
            'script-blocked': 'api.js diblokir (cek tracker/ad blocker browser untuk google.com)',
            'captcha-load-error': 'reCAPTCHA menolak memuat (coba Mode bersih/incognito)',
            'open-failed': 'gagal membuka jendela verifikasi',
            'navigation-error': 'halaman target gagal dimuat',
          };
          const hint = HINT[cmd.code];
          if (hint) this.lastError = hint;

          // Tab tugas ter-redirect ke halaman lain: coba sekali dengan tab baru.
          if (cmd.code === 'tab-redirected' && !this._ext.retried) {
            this._ext.retried = true;
            this._ext.modePreference = 'popup';
            this._ext.forceIframe = false;
            this._ext.ready = false;
            this._ext.state = 'fallback';
            this._emit();
            continue;
          }

          // Error saat masih di iframe -> pindah ke Opsi B, BUKAN skip.
          if (this._ext.modePreference === 'iframe') {
            this._ext.modePreference = 'popup';
            this._ext.state = 'fallback';
            this._ext.ready = false;
            this._ext.error = { code: cmd.code, message: cmd.message || '' };
            this._emit();
            continue;
          }

          // Sudah di Opsi B: tampilkan error dan tetap tunggu pengguna.
          this._ext.error = { code: cmd.code, message: cmd.message || '' };
          this._ext.state = 'error';
          this._emit();
          continue;
        }
      }

      this.lastError = 'timeout menunggu ekstensi';
      this.L.ext.warn('timeout menunggu ekstensi', {
        taskId, type, detik: Math.round((isV3 ? 90000 : 300000) / 1000),
      });
      await worker.captchaSkipped(this.session, c);
      return { skipped: true };
    } finally {
      this.L.ext.info('tugas ekstensi berakhir', { taskId });
      this._ext = null;
      this._emit();
    }
  }

  /** Hub proxy persisten (sekali per proses). */
  async _ensureHub() {
    if (this._hub) return this._hub;
    const port = (this.cfg().liveProxyPort) || 8899;
    try {
      this._hub = await createLiveHub({ port });
    } catch {
      // port tetap sedang dipakai proses lain -> pakai port bebas
      this._hub = await createLiveHub({ port: 0 });
    }
    return this._hub;
  }

  /** v3 — tanpa UI: Chrome headless mengambil token otomatis. */
  async _solveHeadless(c, info) {
    let ua = c.user_agent;
    if (!ua) {
      try {
        const uaRes = await worker.userAgentNew(this.session, c.br);
        if (uaRes.status === 200 && typeof uaRes.data === 'string') ua = uaRes.data;
      } catch { /* opsional */ }
    }

    let sess;
    try {
      sess = await captcha.bukaCaptcha(this.pool, {
        pageUrl: c.page_url,
        siteKey: c.site_key,
        userAgent: ua,
        mode: 'v3',
        widgetSize: info.widget || 'normal',
      });
    } catch (e) {
      this.lastError = e.message;
      await worker.captchaSkipped(this.session, c);
      return { skipped: true };
    }

    this._captchaSession = sess;
    try {
      const deadline = Date.now() + 120000;
      while (Date.now() < deadline) {
        if (this._stop) return { stopped: true };
        const st = await sess.status();
        if (st.state === 'token') {
          const t = await sess.token();
          return await this._submit(c, t);
        }
        if (st.state === 'error') {
          this.lastError = st.error;
          await worker.captchaSkipped(this.session, c);
          return { skipped: true };
        }
        await new Promise((res) => setTimeout(res, 500));
      }
      this.lastError = 'timeout';
      await worker.captchaSkipped(this.session, c);
      return { skipped: true };
    } finally {
      this._captchaSession = null;
      try { await sess.close(); } catch { /* opsional */ }
    }
  }

  async _submit(c, token) {
    // hCaptcha: token berbentuk "response___respkey___:<respkey>".
    let response = token;
    let hcaptchaRespKey = '';
    const sep = '___respkey___:';
    if (typeof token === 'string' && token.includes(sep)) {
      const parts = token.split(sep);
      response = parts[0];
      hcaptchaRespKey = parts[1] || '';
    }
    this.L.ext.info('kirim jawaban ke server', {
      type: this.currentType, len: typeof response === 'string' ? response.length : -1,
      hcaptchaRespKey: !!hcaptchaRespKey,
    });
    const resp = await worker.captchaResponse(
      this.session,
      { ...c, type: this.currentType, ...(hcaptchaRespKey ? { hcaptchaRespKey } : {}) },
      response,
    );
    if (resp.status === 200) {
      this.lastError = null;
      this.L.ext.info('jawaban diterima server', { http: resp.status });
    } else {
      this.lastError = `submit gagal (HTTP ${resp.status})`;
      this.L.ext.warn('jawaban ditolak server', {
        http: resp.status, body: String(resp.text || '').slice(0, 160),
      });
    }
    return { ok: resp.status === 200, status: resp.status, body: resp.text };
  }

  /** Tile asli (JPEG base64) untuk ronde aktif. */
  async tiles() {
    if (!this.round || !this._captchaSession) return null;
    try {
      return await captcha.tileImages(this._captchaSession.cdp);
    } catch {
      return null;
    }
  }
}

module.exports = { WebSession };
