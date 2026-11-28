'use strict';
/**
 * confirm.js — pertanyaan konfirmasi ya/tidak.
 *
 * Aturan keamanan:
 *   - jawaban kosong / Enter  -> TIDAK (default No)
 *   - Ctrl+C / Ctrl+D / EOF   -> TIDAK
 *   - "y"/"ya"/"yes"          -> YA
 *   - stdin berupa pipa       -> tetap dibaca satu baris (mendukung skrip),
 *                                tetapi tanpa input sama sekali = TIDAK
 *
 * Untuk melewati konfirmasi sepenuhnya, gunakan `--yes`.
 */

const readline = require('readline');

const YES = new Set(['y', 'ya', 'yes']);

/**
 * @param {string} question
 * @param {{stream?:NodeJS.WriteStream, input?:NodeJS.ReadStream}} opts
 * @returns {Promise<boolean>}
 */
function confirm(question, { stream = process.stdout, input = process.stdin } = {}) {
  return new Promise((resolve) => {
    const rl = readline.createInterface({ input });
    let done = false;

    const finish = (value) => {
      if (done) return;
      done = true;
      try { rl.close(); } catch { /* abaikan */ }
      resolve(value);
    };

    rl.question(question + ' (y/N) ', (answer) => {
      const a = String(answer).trim().toLowerCase();
      finish(YES.has(a));
    });

    rl.on('close', () => finish(false));       // EOF tanpa jawaban -> tidak
    if (rl.on) rl.on('SIGINT', () => { stream.write('\n'); finish(false); });
  });
}

module.exports = { confirm };
