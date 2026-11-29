'use strict';
/**
 * engine.js — mesin tugas bersama untuk mode terminal dan mode web.
 *
 * Menjaga satu sumber kebenaran untuk:
 *   - status kerja (idle / menunggu / mengerjakan / error)
 *   - pengambilan captcha (retry 3000 ms seperti APK)
 *   - sesi captcha aktif beserta operasi answer/reload/skip
 *   - statistik (terkirim / skip / ronde)
 *
 * Dipakai `ctsolver start` (terminal) dan `ctsolver start --local` (web UI).
 */

const EventEmitter = require('events');

const worker = require('../worker');
const captchaTypes = require('../captchatypes');
const captcha = require('../captcha');

/** Kedipan status untuk indikator elapsed time di UI. */
class Engine extends EventEmitter {
  /**
   * @param {{session:object, pool:object, cfg:object}} opts
   */
  constructor({ session, pool, cfg }) {
    super();
    this.session = session;
    this.pool = pool;
    this.cfg = cfg;

    this.status = 'idle';        // idle | waiting | solving | stopped | error
    this.running = false;
    this.waitStartedAt = null;
    this.taskStartedAt = null;
    this.current = null;         // payload captcha aktif
    this.currentSession = null;  // sesi bukaCaptcha()
    this.currentType = null;
    this.currentInfo = null;

    this.stats = { submitted: 0, skipped: 0, round: 0 };
    this.lastError = null;

    this._loop = null;
    this._stopRequested = false;
  }

  /** Ringkasan status untuk UI/terminal. */
  snapshot() {
    return {
      status: this.status,
      running: this.running,
      waitStartedAt: this.waitStartedAt,
      taskStartedAt: this.taskStartedAt,
      stats: { ...this.stats },
      lastError: this.lastError,
      current: this.current ? {
        pageUrl: this.current.page_url,
        type: this.currentType,
        label: this.currentInfo ? this.currentInfo.label : null,
        prompt: this.currentPrompt || null,
        grid: this.currentGrid || null,
        feedback: this.currentFeedback || null,
        button: this.currentButton || null,
        isFinal: !!this.currentIsFinal,
        roundId: this.currentRoundId || null,
        roundSeq: this.currentRoundSeq || 0,
      } : null,
    };
  }

  _emit() {
    this.emit('update', this.snapshot());
  }

  /** Mulai loop kerja. */
  start() {
    if (this.running) return { ok: false, error: 'sudah berjalan' };
    this.running = true;
    this._stopRequested = false;
    this.status = 'waiting';
    this.waitStartedAt = Date.now();
    this.lastError = null;
    this._emit();
    this._loop = this._run().catch((e) => {
      this.status = 'error';
      this.lastError = e.message;
      this.running = false;
      this._emit();
    });
    return { ok: true };
  }

  /** Hentikan tugas (tetap hidup; bisa start lagi). */
  stop() {
    this._stopRequested = true;
    this.running = false;
    this.status = 'stopped';
    this.waitStartedAt = null;
    this.taskStartedAt = null;
    if (this.currentSession) {
      try { this.currentSession.close(); } catch { /* opsional */ }
      this.currentSession = null;
    }
    this._emit();
    return { ok: true };
  }

  /** Hentikan dan tutup browser (dipakai saat keluar aplikasi). */
  async shutdown() {
    this.stop();
    try { await this.pool.shutdown(); } catch { /* opsional */ }
  }

  async _run() {
    await worker.updateUserStatus(this.session, 'react app started', false);
    const delay = this.cfg.retryDelayMs || 3000;

    while (!this._stopRequested) {
      this.status = 'waiting';
      this.waitStartedAt = Date.now();
      this.current = null;
      this.currentPrompt = null;
      this.currentGrid = null;
      this._emit();

      // --- tunggu tugas ------------------------------------------------
      let payload = null;
      while (!this._stopRequested) {
        const r = await worker.newCaptcha(this.session);
        const c = r.data || {};
        if (c.br && c.page_url) {
          const t = captchaTypes.detectType(c);
          // filter tipe (bila diatur)
          if (this.cfg.type && t !== this.cfg.type) {
            await worker.captchaSkipped(this.session, c);
            this.stats.skipped += 1;
            this._emit();
            await new Promise((res) => setTimeout(res, delay));
            continue;
          }
          payload = c;
          break;
        }
        await new Promise((res) => setTimeout(res, delay));
      }
      if (!payload || this._stopRequested) break;

      // --- kerjakan tugas ---------------------------------------------
      this.stats.round += 1;
      this.current = payload;
      this.currentRoundId = null;
      this.currentRoundSeq = 0;
      this.currentButton = null;
      this.currentIsFinal = false;
      this.currentType = captchaTypes.detectType(payload);
      this.currentInfo = captchaTypes.describe(this.currentType);
      this.status = 'solving';
      this.taskStartedAt = Date.now();
      this.waitStartedAt = null;
      this._emit();

      const result = await this._solve(payload, this.currentType, this.currentInfo);
      if (result.stopped) break;

      if (result.skipped) this.stats.skipped += 1;
      else if (result.ok) this.stats.submitted += 1;

      this.current = null;
      this.currentSession = null;
      this.taskStartedAt = null;
      this._emit();
    }

    if (!this._stopRequested) {
      this.status = 'stopped';
      this.running = false;
      this._emit();
    }
  }

  /** Kerjakan satu captcha lewat sesi browser. */
  async _solve(c, type, info) {
    if (!captchaTypes.isSupported(type)) {
      await worker.captchaSkipped(this.session, c);
      return { skipped: true };
    }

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
        mode: (type === 'v3' || type === 'v3-enterprise') ? 'v3' : 'v2',
        widgetSize: info.widget || 'normal',
      });
    } catch (e) {
      this.lastError = e.message;
      await worker.captchaSkipped(this.session, c);
      return { skipped: true };
    }

    this.currentSession = sess;

    try {
      // v2: klik checkbox otomatis
      if (sess.mode === 'v2') {
        await sess.autoClick();
      }

      // tunggu tantangan/token; perbarui UI selama menunggu
      const deadline = Date.now() + 120000;
      let lastPrompt = null;

      while (Date.now() < deadline) {
        if (this._stopRequested) return { stopped: true };

        const st = await sess.status();

        if (st.state === 'token') {
          const t = await sess.token();
          this.currentPrompt = null;
          this._emit();
          return this._submit(c, type, t);
        }
        if (st.state === 'error') {
          this.lastError = st.error;
          await worker.captchaSkipped(this.session, c);
          return { skipped: true };
        }
        if (st.state === 'challenge') {
          // perbarui bila prompt ATAU identitas ronde berubah
          if (st.prompt !== lastPrompt || !this.currentGrid
              || st.roundId !== this.currentRoundId) {
            lastPrompt = st.prompt;
            this.currentPrompt = st.prompt;
            this.currentFeedback = st.feedback;
            this.currentGrid = { ...st.grid };
            this.currentRoundId = st.roundId || null;
            this.currentButton = st.buttonLabel || null;
            this.currentIsFinal = !!st.isFinal;
            this.currentRoundSeq = (this.currentRoundSeq || 0) + 1;
            this._emit();
          }
          // tunggu perintah UI (answer/reload/skip)
          const cmd = await this._waitCommand(deadline);
          if (!cmd) continue;
          if (cmd.type === 'stop') return { stopped: true };
          if (cmd.type === 'skip') {
            await worker.captchaSkipped(this.session, c);
            return { skipped: true };
          }
          if (cmd.type === 'reload') {
            await sess.reload();
            this.currentGrid = null;
            this.currentPrompt = null;
            this._emit();
            continue;
          }
          if (cmd.type === 'answer') {
            const r = await sess.answer(cmd.cells || []);
            if (!r.ok) {
              this.lastError = r.error;
              this._emit();
            }
            this.currentGrid = null;
            this.currentPrompt = null;
            this._emit();
            continue;
          }
          if (cmd.type === 'reclick') {
            await sess.reclick();
            continue;
          }
        } else {
          // widget tanpa tantangan: tunggu sebentar
          await new Promise((res) => setTimeout(res, 500));
        }
      }

      this.lastError = 'timeout';
      await worker.captchaSkipped(this.session, c);
      return { skipped: true };
    } finally {
      if (sess) { try { await sess.close(); } catch { /* opsional */ } }
      this.currentSession = null;
    }
  }

  /** Kirim token ke server. */
  async _submit(c, type, token) {
    const resp = await worker.captchaResponse(this.session, { ...c, type }, token);
    return { ok: resp.status === 200, status: resp.status, body: resp.text };
  }

  /**
   * Tunggu perintah dari UI. Mengembalikan objek perintah atau null (timeout).
   * @param {number} deadline
   */
  _waitCommand(deadline) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (cmd) => {
        if (settled) return;
        settled = true;
        this.removeListener('command', onCmd);
        clearTimeout(timer);
        resolve(cmd);
      };
      const onCmd = (cmd) => done(cmd);
      const wait = Math.max(0, deadline - Date.now());
      const timer = setTimeout(() => done(null), Math.min(wait, 1000));

      this.once('command', onCmd);
      if (this._pendingCommand) {
        const cmd = this._pendingCommand;
        this._pendingCommand = null;
        done(cmd);
      }
    });
  }

  /** Kirim perintah ke sesi captcha aktif (dari UI). */
  command(cmd) {
    if (!this.currentSession) {
      // belum ada sesi: simpan sebagai perintah berikutnya
      this._pendingCommand = cmd;
      return { ok: true, queued: true };
    }
    this.emit('command', cmd);
    return { ok: true };
  }

  /** Gambar grid aktif (base64 JPEG). */
  async gridImage() {
    if (!this.currentSession) return null;
    return this.currentSession.gridImage();
  }

  /** Gambar widget aktif (base64 JPEG). */
  async widgetImage() {
    if (!this.currentSession) return null;
    return this.currentSession.widgetImage();
  }
}

module.exports = { Engine };
