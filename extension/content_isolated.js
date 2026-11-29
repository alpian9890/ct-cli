'use strict';
/**
 * content_isolated.js — content script pada halaman target (isolated world).
 *
 * Berjalan hanya pada URL yang mengandung __ct_ext=1.
 * Tugas: hentikan parsing situs asli, ganti DOM dengan kartu verifikasi,
 * suntikkan widget_main.js (MAIN world), lalu teruskan event ke background.
 */

(function () {
  if (!location.search.includes('__ct_ext=1')) return;
  // Jangan jalan di dalam iframe reCAPTCHA milik Google.
  if (/google\.com$|gstatic\.com$|recaptcha\.net$/.test(location.hostname)) return;
  if (window.__ctExtPageInstalled) return;
  window.__ctExtPageInstalled = true;

  const urlTaskId = new URLSearchParams(location.search).get('task') || '';
  let currentTask = null;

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

  // ---- terima event dari MAIN world (widget_main.js) --------------------
  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== 'ct-ext-main') return;

    if (d.type === 'READY') send({ kind: 'ready', taskId: urlTaskId, mode: 'iframe' });
    else if (d.type === 'TOKEN') send({ kind: 'token', taskId: urlTaskId, token: d.token });
    else if (d.type === 'ERROR') reportError(d.code || 'captcha-load-error', d.message);
    else if (d.type === 'HELLO') { if (currentTask) window.postMessage({ source:'ct-ext-iso', type:'RENDER', task: currentTask }, '*'); }
  });

  // ---- minta tugas aktif, lalu bangun kartu verifikasi -----------------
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
    // Hentikan unduhan/parsing situs asli secepat mungkin.
    try { window.stop(); } catch { /* opsional */ }

    const cssUrl = chrome.runtime.getURL('widget.css');
    const mainUrl = chrome.runtime.getURL('widget_main.js');

    const title = 'Verifikasi';
    document.documentElement.innerHTML = `
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>${title}</title>
  <link rel="stylesheet" href="${cssUrl}">
</head>
<body>
  <div class="ct-card">
    <div class="ct-head"><span class="ct-dot" id="ct-dot"></span><h1>${title}</h1></div>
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

    // <script> hasil innerHTML tidak pernah dieksekusi; buat elemen baru.
    const el = document.createElement('script');
    el.src = mainUrl;
    el.onerror = () => reportError('widget-script-error', 'gagal memuat widget_main.js');
    document.body.appendChild(el);

    setTimeout(() => {
      const skip = document.getElementById('ct-skip');
      const reload = document.getElementById('ct-reload');
      if (skip) skip.addEventListener('click', () => send({ kind: 'action', taskId: urlTaskId, action: 'skip' }));
      if (reload) reload.addEventListener('click', () => location.reload());
      window.postMessage({ source: 'ct-ext-iso', type: 'RENDER', task }, '*');
      // beri tahu widget bahwa dokumen siap
      window.postMessage({ source: 'ct-ext-iso', type: 'READY_FOR_RENDER', task }, '*');
    }, 0);
  }

  function escapeHtml(s) {
    return String(s).replace(/[<>&"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;' }[c]));
  }
})();
