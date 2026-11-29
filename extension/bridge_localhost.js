'use strict';
/**
 * bridge_localhost.js — content script di dashboard ctsolver (localhost).
 *
 * Hanya menjembatani halaman web <-> service worker:
 *   - halaman mengirim { source:'ctsolver-ui', type:'CT_EXT_INIT' | 'CT_EXT_TASK_UPDATE' }
 *   - halaman menerima { source:'ct-ext', type:'CT_EXT_HELLO' | ... }
 */

(function () {
  if (window.__ctExtBridgeInstalled) return;
  window.__ctExtBridgeInstalled = true;

  const isLocal = /^(localhost|127\.0\.0\.1)$/.test(location.hostname);
  if (!isLocal) return;

  const reply = (type, extra) => {
    window.postMessage({ source: 'ct-ext', type, ...(extra || {}) }, location.origin);
  };

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== 'ctsolver-ui') return;

    if (d.type === 'CT_EXT_PING') {
      // beri tahu halaman bahwa ekstensi terpasang
      reply('CT_EXT_HELLO', { version: '1.0.0' });
      return;
    }

    if (d.type === 'CT_EXT_INIT') {
      chrome.runtime.sendMessage(
        { type: 'CT_EXT_INIT', token: d.token, baseUrl: d.baseUrl },
        (res) => {
          reply('CT_EXT_INIT_ACK', { ok: !!(res && res.ok), error: res && res.error });
        },
      );
      return;
    }

    if (d.type === 'CT_EXT_TASK_UPDATE') {
      chrome.runtime.sendMessage({ type: 'CT_EXT_TASK_UPDATE', task: d.task || null }, () => {
        // baca ulang agar tetap sinkron walau service worker baru bangun
        void chrome.runtime.lastError;
      });
      return;
    }

    if (d.type === 'CT_EXT_FALLBACK') {
      chrome.runtime.sendMessage({ type: 'CT_EXT_REQUEST_FALLBACK' }, () => {
        void chrome.runtime.lastError;
      });
      return;
    }

    if (d.type === 'CT_EXT_IFRAME') {
      chrome.runtime.sendMessage({ type: 'CT_EXT_REQUEST_IFRAME' }, () => {
        void chrome.runtime.lastError;
      });
    }
  });

  // sapa halaman segera, dan sekali lagi setelah ekstensi siap menerima.
  reply('CT_EXT_HELLO', { version: '1.0.0' });
  setTimeout(() => reply('CT_EXT_HELLO', { version: '1.0.0' }), 600);
})();
