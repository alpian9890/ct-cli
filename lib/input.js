'use strict';
/**
 * input.js — pusat input tunggal.
 *
 * Masalah yang diselesaikan:
 *   Saat `ctsolver start` berjalan, REPL memegang stdin (raw mode). Bila
 *   captcha.js juga membuka readline sendiri, keduanya berebut input dan
 *   ketikan pengguna bisa hilang.
 *
 * Solusi: satu hub. REPL mengirim setiap baris ke hub; hub meneruskannya ke
 * pertanyaan yang sedang aktif (mis. "pilih nomor kotak"), atau mengembalikan
 * false agar REPL memperlakukannya sebagai slash command.
 */

const readline = require('readline');

class InputHub {
  constructor() {
    this.pending = null;   // { resolve, question }
    this.replMode = false; // true saat REPL memiliki stdin
  }

  /** REPL aktif memegang stdin. */
  enableRepl() {
    this.replMode = true;
  }

  disableRepl() {
    this.replMode = false;
  }

  /** Apakah ada pertanyaan yang menunggu jawaban? */
  hasPending() {
    return !!this.pending;
  }

  /**
   * Ajukan pertanyaan; resolve dengan { type:'answer'|'hint', value }.
   * @param {string} question
   */
  question(question) {
    // non-REPL: pakai readline biasa
    if (!this.replMode) {
      return new Promise((resolve) => {
        const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
        rl.question(question, (a) => {
          rl.close();
          resolve({ type: 'answer', value: String(a).trim() });
        });
      });
    }

    process.stdout.write(question);
    return new Promise((resolve) => {
      this.pending = { resolve, question };
    });
  }

  /** Cetak ulang pertanyaan yang sedang menunggu (setelah slash command). */
  reprint() {
    if (!this.pending) return false;
    process.stdout.write(this.pending.question);
    return true;
  }

  /** Teks pertanyaan yang sedang aktif, atau null. */
  currentQuestion() {
    return this.pending ? this.pending.question : null;
  }

  /** Kirim isyarat (mis. /skip) ke pertanyaan aktif. */
  hint(name) {
    if (!this.pending) return false;
    const { resolve } = this.pending;
    this.pending = null;
    resolve({ type: 'hint', value: name });
    return true;
  }

  /**
   * REPL meneruskan baris input.
   * @returns {boolean} true bila baris dikonsumsi oleh pertanyaan aktif
   */
  feed(line) {
    if (!this.pending) return false;
    const { resolve } = this.pending;
    this.pending = null;
    resolve({ type: 'answer', value: String(line).trim() });
    return true;
  }

  /**
   * Batalkan pertanyaan aktif (mis. Ctrl+C).
   * @returns {boolean} true bila ada pertanyaan yang dibatalkan
   */
  cancel() {
    if (!this.pending) return false;
    const { resolve } = this.pending;
    this.pending = null;
    resolve({ type: 'cancel' });
    return true;
  }

  /**
   * Hentikan pertanyaan aktif karena pengguna meminta berhenti (/stop).
   * Berbeda dari cancel: pemanggil tahu ini permintaan berhenti task.
   */
  abort() {
    if (!this.pending) return false;
    const { resolve } = this.pending;
    this.pending = null;
    resolve({ type: 'hint', value: 'stop' });
    return true;
  }
}

module.exports = new InputHub();
