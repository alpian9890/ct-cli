'use strict';
/**
 * captchatypes.js — pemetaan tipe captcha.
 *
 * Dua sumber:
 *   1. APK (assets/index.android.bundle, modul render dispatcher) — daftar
 *      tipe yang dikenali aplikasi:
 *        v2, invisible, v3, enterprise, capy, geetest, geetestv4,
 *        hcaptcha, hcaptchaInvisible, tiktok, funcaptcha
 *   2. `type_of_captchas/README.md` — daftar dukungan yang diminta:
 *        Grid Image, BLS Captcha, reCAPTCHA v2, v2 Invisible, v2 Callback,
 *        v2 Enterprise, v3, v3 Enterprise, Cloudflare Turnstile,
 *        Cloudflare Challenge, Geetest v3
 *
 * Modul ini TIDAK menebak: ia memetakan field respons server yang benar-benar
 * dikirim (is_v3, is_hcaptcha, is_geetest, ...) ke satu tipe, lalu memberi
 * strategi yang sesuai.
 */

/**
 * Strategi:
 *   widget  : butuh merender widget di browser lalu user berinteraksi
 *   token   : token didapat otomatis tanpa interaksi
 *   proxy   : harus diselesaikan di halaman asli (tidak bisa di-widget-kan)
 */
const STRATEGY = {
  WIDGET: 'widget',
  TOKEN: 'token',
  PROXY: 'proxy',
};

/**
 * Deteksi tipe dari payload `captcha/new`.
 * Urutan penting: paling spesifik dulu.
 */
function detectType(c = {}) {
  // --- reCAPTCHA family ------------------------------------------------
  if (c.is_v3 && c.is_enterprise) return 'v3-enterprise';
  if (c.is_v3) return 'v3';
  if (c.is_enterprise) return 'v2-enterprise';
  if (c.is_invisible) return 'v2-invisible';

  // --- host lain -------------------------------------------------------
  if (c.is_hcaptcha_invisible) return 'hcaptcha-invisible';
  if (c.is_hcaptcha) return 'hcaptcha';
  if (c.is_geetest_v4) return 'geetestv4';
  if (c.is_geetest) return 'geetest';
  if (c.is_funcaptcha) return 'funcaptcha';
  if (c.is_turnstile) return 'turnstile';
  if (c.is_capy) return 'capy';
  if (c.is_tiktok) return 'tiktok';
  if (c.is_cf_challenge) return 'cloudflare-challenge';
  if (c.is_bls) return 'bls';

  // --- default: reCAPTCHA v2 checkbox ---------------------------------
  return 'v2';
}

/** Info penanganan per tipe. */
function describe(type) {
  switch (type) {
    case 'v2':
      return {
        label: 'reCAPTCHA v2 (checkbox)',
        strategy: STRATEGY.WIDGET,
        site: 'google.com/recaptcha',
        widget: 'normal',
        note: 'klik "I\'m not a robot", lalu jawab grid gambar',
      };
    case 'v2-invisible':
      return {
        label: 'reCAPTCHA v2 Invisible',
        strategy: STRATEGY.WIDGET,
        site: 'google.com/recaptcha',
        widget: 'invisible',
        note: 'token otomatis; grid muncul bila Google menilai perlu',
      };
    case 'v2-enterprise':
      return {
        label: 'reCAPTCHA v2 Enterprise',
        strategy: STRATEGY.WIDGET,
        site: 'google.com/recaptcha/enterprise',
        widget: 'normal',
        note: 'sama seperti v2, endpoint enterprise',
      };
    case 'v3':
      return {
        label: 'reCAPTCHA v3',
        strategy: STRATEGY.TOKEN,
        site: 'google.com/recaptcha',
        widget: 'invisible',
        note: 'token otomatis tanpa interaksi',
      };
    case 'v3-enterprise':
      return {
        label: 'reCAPTCHA v3 Enterprise',
        strategy: STRATEGY.TOKEN,
        site: 'google.com/recaptcha/enterprise',
        widget: 'invisible',
        note: 'token otomatis, metadata enterprise',
      };
    case 'hcaptcha':
      return { label: 'hCaptcha', strategy: STRATEGY.WIDGET, site: 'hcaptcha.com', widget: 'normal', note: 'klik checkbox lalu jawab grid' };
    case 'hcaptcha-invisible':
      return { label: 'hCaptcha Invisible', strategy: STRATEGY.WIDGET, site: 'hcaptcha.com', widget: 'invisible', note: 'token otomatis' };
    case 'geetest':
      return { label: 'Geetest v3', strategy: STRATEGY.WIDGET, site: 'geetest.com', widget: 'slide', note: 'puzzle geser' };
    case 'geetestv4':
      return { label: 'Geetest v4', strategy: STRATEGY.WIDGET, site: 'geetest.com', widget: 'slide', note: 'puzzle geser v4' };
    case 'funcaptcha':
      return { label: 'FunCaptcha (Arkose)', strategy: STRATEGY.WIDGET, site: 'arkoselabs.com', widget: 'normal', note: 'puzzle rotasi' };
    case 'turnstile':
      return { label: 'Cloudflare Turnstile', strategy: STRATEGY.WIDGET, site: 'challenges.cloudflare.com', widget: 'normal', note: 'klik checkbox' };
    case 'cloudflare-challenge':
      return { label: 'Cloudflare Challenge', strategy: STRATEGY.PROXY, site: 'cloudflare.com', widget: null, note: 'harus diselesaikan di halaman asli' };
    case 'capy':
      return { label: 'Capy Puzzle', strategy: STRATEGY.WIDGET, site: 'capy.me', widget: 'slide', note: 'puzzle geser' };
    case 'tiktok':
      return { label: 'TikTok captcha', strategy: STRATEGY.WIDGET, site: 'tiktok.com', widget: 'normal', note: 'puzzle' };
    case 'bls':
      return { label: 'BLS Captcha (grid numerik 3x3)', strategy: STRATEGY.WIDGET, site: 'bls', widget: 'grid3x3', note: 'instruksi numerik per kotak' };
    case 'grid':
      return { label: 'Grid Image (3x3 / 4x4)', strategy: STRATEGY.WIDGET, site: 'generic', widget: 'grid', note: 'klasifikasi gambar per kotak' };
    default:
      return { label: `Tidak dikenal (${type})`, strategy: STRATEGY.WIDGET, site: 'unknown', widget: 'normal', note: 'diperlakukan seperti v2' };
  }
}

/** true bila tipe ini bisa dikerjakan lewat widget di browser. */
function isSupported(type) {
  const d = describe(type);
  return d.strategy === STRATEGY.WIDGET || d.strategy === STRATEGY.TOKEN;
}

/** Tabel ringkas untuk ditampilkan ke user (`node main.js types`). */
function table() {
  const types = [
    'v2', 'v2-invisible', 'v2-enterprise', 'v3', 'v3-enterprise',
    'hcaptcha', 'hcaptcha-invisible', 'geetest', 'geetestv4', 'funcaptcha',
    'turnstile', 'capy', 'tiktok', 'cloudflare-challenge', 'bls', 'grid',
  ];
  return types.map((t) => {
    const d = describe(t);
    return { type: t, label: d.label, strategy: d.strategy, note: d.note };
  });
}

module.exports = { detectType, describe, isSupported, table, STRATEGY };
