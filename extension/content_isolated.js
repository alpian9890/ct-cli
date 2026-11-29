'use strict';
/**
 * content_isolated.js — content script pada halaman target (isolated world).
 *
 * Berjalan hanya pada URL yang mengandung __ct_ext=1.
 *
 * Konfigurasi tugas dibawa di URL (k, t, s, e, v3, a) sehingga halaman bisa
 * dibangun SINKRON di document_start — tanpa menunggu IPC. Ini penting agar
 * skrip/meta-refresh situs asli tidak sempat me-redirect tab.
 */

(function () {
  if (!location.search.includes('__ct_ext=1')) return;
  if (/google\.com$|gstatic\.com$|recaptcha\.net$/.test(location.hostname)) return;
  if (window.__ctExtPageInstalled) return;
  window.__ctExtPageInstalled = true;

  const p = new URLSearchParams(location.search);
  const urlTaskId = p.get('task') || '';
  const mode = window.self !== window.top ? 'iframe' : 'popup';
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

  // ---- event dari MAIN world (widget_main.js) ---------------------------
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== 'ct-ext-main') return;
    if (d.type === 'READY') send({ kind: 'ready', taskId: urlTaskId, mode });
    else if (d.type === 'TOKEN') send({ kind: 'token', taskId: urlTaskId, token: d.token });
    else if (d.type === 'ERROR') reportError(d.code || 'captcha-load-error', d.message);
    else if (d.type === 'HELLO' && !rendered && window.__ctTask) {
      rendered = true;
      post({ type: 'RENDER', task: window.__ctTask });
    }
  });

  const post = (msg) => window.postMessage({ source: 'ct-ext-iso', ...msg }, '*');

  // ---- konfigurasi sinkron dari URL ------------------------------------
  const siteKey = p.get('k') || '';
  if (siteKey) {
    const task = {
      taskId: urlTaskId,
      host: location.hostname,
      siteKey,
      type: p.get('t') || 'v2',
      size: p.get('s') || 'normal',
      enterprise: p.get('e') === '1',
      isV3: p.get('v3') === '1',
      action: p.get('a') || '',
    };
    window.__ctTask = task;
    // DOM dipasang lebih dulu, parsing dihentikan setelahnya (lihat commitDom).
    build(task);
    return;
  }

  // ---- jalur lama (bila URL tanpa konfigurasi) -------------------------
  try {
    chrome.runtime.sendMessage({ type: 'CT_EXT_GET_TASK' }, (res) => {
      void chrome.runtime.lastError;
      const task = res && res.task;
      if (!task) return reportError('no-task', 'tidak ada tugas aktif');
      if (urlTaskId && task.taskId !== urlTaskId) {
        return reportError('task-mismatch', 'tugas tidak cocok dengan URL');
      }
      window.__ctTask = task;
      build(task);
    });
  } catch {
    reportError('extension-error', 'tidak bisa menghubungi ekstensi');
  }

  /**
   * Pasang DOM kartu dengan aman.
   * Di subframe pada document_start, documentElement kadang belum ada dan
   * window.stop() bisa membatalkan dokumen -> hasilnya halaman putih.
   * Karena itu: pasang DOM DULU, baru hentikan parsing, lalu verifikasi.
   */
  function commitDom(html, done) {
    const apply = () => {
      try {
        if (!document.documentElement) return false;
        document.documentElement.innerHTML = html;
        try { window.stop(); } catch { /* opsional */ }
        return !!document.querySelector('.ct-card');
      } catch { return false; }
    };

    if (apply()) return done();

    let n = 0;
    const timer = setInterval(() => {
      n += 1;
      if (apply()) { clearInterval(timer); return done(); }
      if (n >= 30) {
        clearInterval(timer);
        reportError('render-dom-error', 'gagal memasang kartu verifikasi');
      }
    }, 40);
  }

  function build(task) {
    const cssUrl = chrome.runtime.getURL('widget.css');
    const mainUrl = chrome.runtime.getURL('widget_main.js');

    const html = `
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Verifikasi</title>
  <link rel="stylesheet" href="${cssUrl}">
</head>
<body>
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
  </div>
</body>`;

    commitDom(html, () => {
      const skip = document.getElementById('ct-skip');
      if (skip) skip.addEventListener('click', () => {
        send({ kind: 'action', taskId: urlTaskId, action: 'skip' });
      });
      const reload = document.getElementById('ct-reload');
      if (reload) reload.addEventListener('click', () => location.reload());

      // <script> hasil innerHTML tidak pernah dieksekusi; buat elemen baru.
      const el = document.createElement('script');
      el.src = mainUrl;
      el.onerror = () => reportError('widget-script-error', 'gagal memuat widget_main.js');
      document.body.appendChild(el);

      setTimeout(() => {
        if (!rendered && window.__ctTask) {
          rendered = true;
          post({ type: 'RENDER', task: window.__ctTask });
        }
      }, 400);
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/[<>&"]/g, (c) => ({
      '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;',
    }[c]));
  }
})();
