'use strict';
/**
 * live.js — indikator status satu baris (elapsed time + animasi).
 *
 * Dipakai `ctsolver start`: menampilkan bahwa proses masih hidup selama
 * menunggu tugas (retry tiap 3000 ms, sama seperti tombol Start di APK),
 * lalu berhenti saat tugas datang dan mulai lagi setelah tugas selesai.
 *
 * Semua keluaran ke stderr agar tidak mengganggu stdout/pipa.
 */

const SPIN = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'];

const COLORS = [36, 35, 34, 33, 32, 36]; // cyan, magenta, blue, yellow, green

function fmt(ms) {
  const total = Math.floor(ms / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
}

class LiveStatus {
  /**
   * @param {{label?:string, intervalMs?:number, stream?:NodeJS.WriteStream}} opts
   */
  constructor({ label = 'menunggu tugas', intervalMs = 250, stream = process.stderr } = {}) {
    this.label = label;
    this.intervalMs = intervalMs;
    this.stream = stream;
    this.timer = null;
    this.startAt = 0;
    this.frame = 0;
    this.paused = false;
    this.enabled = !!stream.isTTY;
    this.lastLen = 0;
  }

  /** Mulai/reset penghitung waktu. */
  start(label) {
    if (label) this.label = label;
    this.startAt = Date.now();
    this.frame = 0;
    if (!this.enabled) {
      // non-TTY: cukup cetak sekali agar log tetap informatif
      this.stream.write(`${this.label}...\n`);
      return;
    }
    if (this.timer) return;
    this.timer = setInterval(() => this.render(), this.intervalMs);
    if (this.timer.unref) this.timer.unref();
    this.render();
  }

  /** Hentikan sementara (mis. saat menunggu input pengguna). */
  pause() {
    this.paused = true;
    this.clearLine();
  }

  /** Lanjutkan setelah pause. */
  resume() {
    this.paused = false;
    if (this.timer) this.render();
  }

  /** Hentikan total dan bersihkan baris. */
  stop({ clear = true } = {}) {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (clear) this.clearLine();
  }

  /** Cetak pesan permanen di atas indikator. */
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
    this.lastLen = 0;
  }

  render() {
    if (!this.enabled || this.paused) return;
    const elapsed = Date.now() - this.startAt;
    const spin = SPIN[this.frame % SPIN.length];
    const color = COLORS[Math.floor(this.frame / 4) % COLORS.length];
    this.frame++;

    const text = ` ${spin} ${this.label} ${fmt(elapsed)} `;
    this.stream.write(`\r\x1b[2K\x1b[${color}m${text}\x1b[0m`);
    this.lastLen = text.length;
  }
}

module.exports = { LiveStatus, fmt };
