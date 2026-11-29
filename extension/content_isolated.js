'use strict';
/**
 * content_isolated.js — content script pada halaman target (isolated world).
 *
 * Berjalan hanya pada URL yang mengandung __ct_ext=1.
 * Urutan kerja dibuat sinkron agar skrip situs asli tidak sempat berjalan:
 *   1. hentikan parsing (window.stop) segera,
 *   2. ganti seluruh dokumen (document.open/write/close) — ini juga membuang
 *      listener/DOM situs asli,
 *   3. minta tugas aktif ke background,
 *   4. suntikkan widget_main.js (MAIN world) dan lakukan satu handshake.
 */

(function () {
  if (!location.search.includes('__ct_ext=1')) return;
  if (/google\.com$|gstatic\.com$|recaptcha\.net$/.test(location.hostname)) return;
  if (window.__ctExtPageInstalled) return;
  window.__ctExtPageInstalled = true;

  const urlTaskId = new URLSearchParams(location.search).get('task') || '';
  const mode = window.self !== window.top ? 'iframe' : 'popup';
  let currentTask = null;
  let rendered = false;

  const send = (event) => {
    try {
      chrome.runtime.sendMessage({ type: 'CT_EXT_EVENT', event }, () => {
        void chrome.runtime.lastError;
      });
    } catch { /* ekstensi di-reload */ }
  };

  const reportError = (code, message) => {
    send({ kind: 'error', taskId: urlTaskId, code, message: String(message || '') });
  };

  // 1) Hentikan situs asli SEKARANG, sebelum IPC apa pun.
  try { window.stop(); } catch { /* opsional */ }
  try {
    document.open();
    document.write('<!doctype html><html><head><meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1"></head>'
      + '<body></body></html>');
    document.close();
  } catch { /* bila diblokir, lanjutkan dengan penggantian DOM biasa */ }

  // ---- terima event dari MAIN world (widget_main.js) --------------------
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== 'ct-ext-main') return;

    if (d.type === 'READY') send({ kind: 'ready', taskId: urlTaskId, mode });
    else if (d.type === 'TOKEN') send({ kind: 'token', taskId: urlTaskId, token: d.token });
    else if (d.type === 'ERROR') reportError(d.code || 'captcha-load-error', d.message);
    else if (d.type === 'HELLO') {
      // satu jalur handshake: balas sekali
      if (currentTask && !rendered) {
        rendered = true;
        post({ type: 'RENDER', task: currentTask });
      }
    }
  });

  const post = (msg) => window.postMessage({ source: 'ct-ext-iso', ...msg }, '*');

  // 3) Minta tugas aktif
  try {
    chrome.runtime.sendMessage({ type: 'CT_EXT_GET_TASK' }, (res) => {
      void chrome.runtime.lastError;
      const task = res && res.task;
      if (!task) return reportError('no-task', 'tidak ada tugas aktif');
      if (urlTaskId && task.taskId !== urlTaskId) {
        return reportError('task-mismatch', 'tugas tidak cocok dengan URL');
      }
      currentTask = task;
      build(task);
    });
  } catch {
    reportError('extension-error', 'tidak bisa menghubungi ekstensi');
  }

  function build(task) {
    const cssUrl = chrome.runtime.getURL('widget.css');
    const mainUrl = chrome.runtime.getURL('widget_main.js');

    document.documentElement.setAttribute('data-ct', 'page');
    document.head.innerHTML = '<meta charset="utf-8">'
      + '<meta name="viewport" content="width=device-width,initial-scale=1">'
      + '<title>Verifikasi</title>'
      + `<link rel="stylesheet" href="${cssUrl}">`;
    document.body.innerHTML = `
  <div class="ct-card">
    <div class="ct-head"><span class="ct-dot" id="ct-dot"></span><h1>Verifikasi</h1></div>
    <p class="ct-host">${escapeHtml(task.host || '')}</p>
    <p class="ct-prompt" id="ct-prompt">Menyiapkan verifikasi…</p>
    <div id="ct-widget" class="ct-widget"></div>
    <div class="ct-row">
      <button id="ct-skip" type="button">Lewati</button>
      <button id="ct-reload" type="button">Muat ulang</button>
    </div>
    <div class="ct-note">Selesaikan verifikasi di atas — hasil terkirim otomatis.</div>
  </div>`;

    document.getElementById('ct-skip').addEventListener('click', () => {
      send({ kind: 'action', taskId: urlTaskId, action: 'skip' });
    });
    document.getElementById('ct-reload').addEventListener('click', () => location.reload());

    // <script> hasil innerHTML tidak pernah dieksekusi; buat elemen baru.
    const el = document.createElement('script');
    el.src = mainUrl;
    el.onerror = () => reportError('widget-script-error', 'gagal memuat widget_main.js');
    document.body.appendChild(el);

    // Jaring pengaman bila HELLO tidak pernah datang.
    setTimeout(() => {
      if (!rendered && currentTask) {
        rendered = true;
        post({ type: 'RENDER', task: currentTask });
      }
    }, 500);
  }

  function escapeHtml(s) {
    return String(s).replace(/[<>&"]/g, (c) => ({
      '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;',
    }[c]));
  }
})();
