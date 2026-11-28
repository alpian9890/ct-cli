'use strict';
/**
 * repl.js — penghitung waktu hidup + papan ketik untuk mode interaktif.
 *
 * Dua bagian:
 *
 * 1. LiveStatus
 *    Baris status satu-baris (stderr) berisi elapsed time beranimasi, sehingga
 *    pengguna tahu proses masih hidup saat menunggu tugas (retry tiap 3 detik
 *    seperti tombol Start di APK).
 *
 * 2. CommandLine
 *    Membaca stdin dalam mode raw:
 *      - ketik '/'  -> daftar saran perintah muncul
 *      - Tab        -> lengkapi perintah yang sedang diketik
 *      - Enter      -> kirim perintah
 *      - Esc        -> batalkan input
 *    Selama pengguna mengetik, pemanggil memberi tahu task agar pause.
 */

const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];
const COLORS = [36, 35, 34, 33, 32, 36];

function fmt(ms) {
  const t = Math.floor(ms / 1000);
  return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
}

// ---------------------------------------------------------------------------
// LiveStatus
// ---------------------------------------------------------------------------

class LiveStatus {
  constructor({ label = 'menunggu tugas', intervalMs = 200, stream = process.stderr } = {}) {
    this.label = label;
    this.intervalMs = intervalMs;
    this.stream = stream;
    this.timer = null;
    this.startAt = 0;
    this.frame = 0;
    this.paused = false;
    this.enabled = !!stream.isTTY && !process.env.CTSOLVER_PLAIN;
  }

  start(label) {
    if (label) this.label = label;
    this.startAt = Date.now();
    this.frame = 0;
    if (!this.enabled) {
      this.stream.write(`${this.label}...\n`);
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => this.render(), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    this.render();
  }

  pause() {
    this.paused = true;
    this.clearLine();
  }

  resume() {
    if (!this.paused) return;
    this.paused = false;
    if (this.timer) this.render();
  }

  stop({ clear = true } = {}) {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (clear) this.clearLine();
  }

  /** Tulis baris permanen tanpa merusak indikator. */
  log(msg) {
    if (this.enabled) {
      this.clearLine();
      this.stream.write(msg + '\n');
      if (this.timer && !this.paused) this.render();
    } else {
      this.stream.write(msg + '\n');
    }
  }

  clearLine() {
    if (!this.enabled) return;
    this.stream.write('\r\x1b[2K');
  }

  render() {
    if (!this.enabled || this.paused) return;
    const elapsed = Date.now() - this.startAt;
    const spin = SPIN[this.frame % SPIN.length];
    const color = COLORS[Math.floor(this.frame / 4) % COLORS.length];
    this.frame += 1;
    const text = ` ${spin} ${this.label} ${fmt(elapsed)} `;
    this.stream.write(`\r\x1b[2K\x1b[${color}m${text}\x1b[0m`);
  }
}

// ---------------------------------------------------------------------------
// CommandLine
// ---------------------------------------------------------------------------

const ANSI = {
  reset: '\x1b[0m',
  dim: '\x1b[2m',
  bold: '\x1b[1m',
  cyan: '\x1b[36m',
  green: '\x1b[32m',
  yellow: '\x1b[33m',
};

const isTTY = () => !!process.stdin.isTTY && !process.env.CTSOLVER_PLAIN;

class CommandLine {
  /**
   * @param {object} opts
   * @param {Array<{name:string, args?:string, desc:string}>} opts.commands
   * @param {(line:string)=>void} opts.onSubmit
   * @param {()=>void} [opts.onType] dipanggil saat pengguna mulai mengetik
   * @param {()=>void} [opts.onCancel] dipanggil saat input dibatalkan
   */
  constructor({ commands, onSubmit, onType, onCancel, onInterrupt, hub }) {
    this.commands = commands;
    this.onSubmit = onSubmit;
    this.onType = onType;
    this.onCancel = onCancel;
    this.onInterrupt = onInterrupt;
    this.hub = hub || null;
    this.buf = '';
    this.active = false;
    this.suggestions = [];
    this.start();
  }

  start() {
    if (!isTTY()) {
      // non-TTY: baca baris biasa (cocok untuk pipe/uji)
      this.readline = require('readline').createInterface({ input: process.stdin });
      this.readline.on('line', (line) => this.onSubmit(line.trim()));
      return;
    }
    this.active = true;
    process.stdin.setRawMode(true);
    process.stdin.resume();
    process.stdin.setEncoding('utf8');
    this.onData = (chunk) => this.handle(chunk);
    process.stdin.on('data', this.onData);
  }

  stop() {
    if (!isTTY()) {
      if (this.readline) this.readline.close();
      return;
    }
    if (this.onData) process.stdin.removeListener('data', this.onData);
    try { process.stdin.setRawMode(false); } catch { /* abaikan */ }
    process.stdin.pause();
    this.active = false;
  }

  /** Cocokkan awalan perintah. */
  match(prefix) {
    const p = prefix.replace(/^\//, '').toLowerCase();
    return this.commands
      .filter((c) => c.name.toLowerCase().startsWith(p))
      .slice(0, 8);
  }

  prompt() {
    return `${this.buf}`;
  }

  redraw() {
    if (!isTTY()) return;
    let line = `\r\x1b[2K${ANSI.cyan}>${ANSI.reset} ${this.prompt()}`;
    if (!this.buf.startsWith('/') && !(this.hub && this.hub.hasPending())) {
      line += `${ANSI.dim}  (ketik / untuk perintah)${ANSI.reset}`;
    }
    process.stdout.write(line);

    if (this.suggestions.length) {
      for (const s of this.suggestions) {
        const args = s.args ? ` ${s.args}` : '';
        process.stdout.write(`\n   ${ANSI.green}/${s.name}${ANSI.reset}${ANSI.dim}${args}${ANSI.reset}`
          + `  ${ANSI.dim}${s.desc}${ANSI.reset}`);
      }
      process.stdout.write(`\x1b[${this.suggestions.length}A`);
    }
  }

  handle(chunk) {
    for (const ch of chunk) {
      // Enter
      if (ch === '\r' || ch === '\n') {
        process.stdout.write('\n');
        const line = this.buf.trim();
        this.buf = '';
        this.suggestions = [];

        // Slash command SELALU dijalankan, bahkan saat captcha menunggu
        // jawaban. Tanpa ini, "/stop" akan dianggap jawaban "1-9" (tidak valid).
        if (line && line.startsWith('/')) {
          this.onSubmit(line);
          continue;
        }

        // Jawaban biasa -> teruskan ke pertanyaan yang aktif
        if (this.hub && this.hub.hasPending()) {
          if (line) this.hub.feed(line);
          continue;
        }

        if (line) this.onSubmit(line);
        continue;
      }

      // Ctrl+C -> hentikan aplikasi (raw mode mematikan SIGINT bawaan).
      if (ch === '\x03') {
        this.buf = '';
        this.suggestions = [];
        process.stdout.write('\n');
        if (this.onInterrupt) this.onInterrupt();
        continue;
      }

      // Esc -> batalkan prompt yang sedang aktif saja
      if (ch === '\x1b') {
        this.buf = '';
        this.suggestions = [];
        process.stdout.write('\n');
        if (this.hub && this.hub.hasPending()) this.hub.cancel();
        if (this.onCancel) this.onCancel();
        continue;
      }

      // Tab -> lengkapi saran pertama
      if (ch === '\t') {
        if (this.suggestions.length) {
          this.buf = '/' + this.suggestions[0].name;
          this.suggestions = this.match(this.buf);
        }
        this.redraw();
        continue;
      }

      // Backspace
      if (ch === '\x7f' || ch === '\b') {
        this.buf = this.buf.slice(0, -1);
        this.suggestions = this.buf.startsWith('/') && !this.buf.includes(' ')
          ? this.match(this.buf)
          : [];
        this.redraw();
        continue;
      }

      // Abaikan karakter kontrol lain
      if (ch < ' ') continue;

      if (!this.buf && this.onType) this.onType();
      this.buf += ch;

      if (this.buf.startsWith('/') && !this.buf.includes(' ')) {
        this.suggestions = this.match(this.buf);
      } else {
        this.suggestions = [];
      }
      this.redraw();
    }
  }
}

module.exports = { LiveStatus, CommandLine, fmt, ANSI };
