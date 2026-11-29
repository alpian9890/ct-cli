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

    const criticalCss = `
*{box-sizing:border-box}
html,body{margin:0;min-height:100%;background:#f4f5f7;color:#111318;
 font:14px/1.45 -apple-system,system-ui,"Segoe UI",Roboto,sans-serif}
.ct-card{width:100%;max-width:420px;margin:6px auto 10px;padding:12px 12px 10px;
 background:#fff;border-radius:14px;box-shadow:0 6px 24px rgba(0,0,0,.10)}
.ct-head{display:flex;align-items:center;gap:8px;margin-bottom:4px}
.ct-dot{width:8px;height:8px;border-radius:50%;background:#f5a623;flex:0 0 auto}
.ct-dot.ok{background:#1e9e5a}.ct-dot.err{background:#d93025}
.ct-head h1{font-size:15px;margin:0;font-weight:650}
.ct-host{color:#5f6570;font-size:12px;margin:0 0 12px;word-break:break-all}
.ct-prompt{font-size:14px;font-weight:600;margin:0 0 10px;min-height:20px}
.ct-widget{display:flex;justify-content:center;margin:4px 0 10px;min-height:78px}
.ct-row{display:flex;gap:8px}
.ct-row button{flex:1;padding:10px 12px;border-radius:9px;border:1px solid #dfe3e8;
 background:#fff;color:#111318;font:inherit;font-weight:600;cursor:pointer}
.ct-note{margin-top:10px;font-size:11px;color:#5f6570;text-align:center}`;

    const html = `
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Verifikasi</title>
  <style>${criticalCss}</style>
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

      // Kabari dashboard: dokumen ini memuat tugas mana. Dipakai untuk
      // mendeteksi iframe yang masih menampilkan tugas lama.
      try {
        window.parent.postMessage({
          source: 'ct-ext-page', type: 'LOADED',
          taskId: urlTaskId, host: location.hostname,
        }, '*');
      } catch { /* opsional */ }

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
