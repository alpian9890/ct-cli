'use strict';
/**
 * widget_main.js — berjalan di MAIN world halaman target.
 *
 * Merender reCAPTCHA asli (v2 / v2-invisible / v2-enterprise / v3 /
 * v3-enterprise) memakai api.js atau enterprise.js Google, lalu melaporkan
 * READY / TOKEN / ERROR ke content script lewat window.postMessage.
 */

(function () {
  if (window.__ctExtWidgetInstalled) return;
  window.__ctExtWidgetInstalled = true;

  let task = null;
  let rendered = false;      // render v2 sudah dimulai
  let tokenSent = false;     // token hanya dikirim sekali
  let triedFallback = false;
  let readySent = false;
  let pollTimer = null;
  let renderTimer = null;

  const log = (s) => { window.__ctWidgetLog = s; };
  const toIso = (msg) => window.postMessage({ source: 'ct-ext-main', ...msg }, '*');

  const setPrompt = (t) => {
    const el = document.getElementById('ct-prompt');
    if (el && el.textContent !== t) el.textContent = t;
  };
  const setDot = (cls) => {
    const d = document.getElementById('ct-dot');
    if (d) d.className = `ct-dot ${cls || ''}`.trim();
  };
  const targetEl = () => document.getElementById('ct-widget');

  /**
   * enterprise.js menaruh API di grecaptcha.enterprise, bukan di grecaptcha.
   */
  function gcApi(t) {
    if (t && t.enterprise && typeof grecaptcha !== 'undefined'
      && grecaptcha && grecaptcha.enterprise) {
      return grecaptcha.enterprise;
    }
    return typeof grecaptcha !== 'undefined' ? grecaptcha : null;
  }

  const sendReady = () => {
    if (readySent) return;
    readySent = true;
    toIso({ type: 'READY' });
  };

  const sendToken = (token) => {
    if (tokenSent) return;
    tokenSent = true;
    setDot('ok');
    setPrompt('Terverifikasi');
    toIso({ type: 'TOKEN', token });
  };

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== 'ct-ext-iso') return;
    if (d.type === 'RENDER' && d.task) {
      if (task && task.taskId === d.task.taskId && rendered) return;  // sekali saja
      task = d.task;
      start();
    }
  });

  // Minta tugas bila pesan RENDER terlewat (urutan muat script).
  toIso({ type: 'HELLO' });

  function apiFile(t) {
    return t.enterprise ? 'enterprise.js' : 'api.js';
  }

  function loadScript(domain, t, cb) {
    document.querySelectorAll('script[data-ct-recaptcha]').forEach((s) => s.remove());
    const s = document.createElement('script');
    s.setAttribute('data-ct-recaptcha', '1');
    const q = t.isV3
      ? `?render=${encodeURIComponent(t.siteKey)}&hl=en`
      : '?render=explicit&hl=en';
    s.src = `https://${domain}/recaptcha/${apiFile(t)}${q}`;
    s.onload = () => { log('script-onload'); cb(true); };
    s.onerror = s.onabort = () => { log('script-error'); cb(false); };
    document.head.appendChild(s);
  }

  function isHcaptcha(t) {
    return !!(t && (t.type === 'hcaptcha' || t.type === 'hcaptcha-invisible'));
  }

  function start() {
    if (!task) return;
    if (isHcaptcha(task)) startHcaptcha();
    else if (task.isV3) startV3();
    else startV2();
  }

  // ------------------------------------------------------------- hCaptcha --
  function loadHcaptchaApi(cb) {
    document.querySelectorAll('script[data-ct-hcaptcha]').forEach((s) => s.remove());
    const s = document.createElement('script');
    s.setAttribute('data-ct-hcaptcha', '1');
    s.src = 'https://js.hcaptcha.com/1/api.js?render=explicit&hl=en';
    s.async = true;
    s.defer = true;
    s.onload = () => { log('hcaptcha-script-onload'); cb(true); };
    s.onerror = s.onabort = () => { log('hcaptcha-script-error'); cb(false); };
    document.head.appendChild(s);
  }

  function startHcaptcha() {
    setPrompt('Selesaikan verifikasi di bawah ini.');
    loadHcaptchaApi((ok) => {
      if (!ok) {
        toIso({ type: 'ERROR', code: 'script-blocked', message: 'js.hcaptcha.com gagal dimuat' });
        return;
      }
      let n = 0;
      if (pollTimer) clearInterval(pollTimer);
      pollTimer = setInterval(() => {
        n += 1;
        if (window.hcaptcha && typeof window.hcaptcha.render === 'function') {
          clearInterval(pollTimer);
          pollTimer = null;
          const host = targetEl();
          if (!host) return;
          host.innerHTML = '';
          const invisible = task.type === 'hcaptcha-invisible' || task.size === 'invisible';
          try {
            const id = window.hcaptcha.render(host, {
              sitekey: task.siteKey,
              theme: 'light',
              size: invisible ? 'invisible' : 'normal',
              callback: (tk) => {
                // CT mengharapkan "response___respkey___:<respkey>" untuk hCaptcha.
                let out = tk;
                try {
                  const rk = window.hcaptcha.getRespKey(id);
                  if (rk) out = `${tk}___respkey___:${rk}`;
                } catch { /* opsional */ }
                sendToken(out);
              },
              'error-callback': (e) => toIso({
                type: 'ERROR', code: 'hcaptcha-error', message: String(e || ''),
              }),
              'expired-callback': () => setDot(''),
            });
            rendered = true;
            if (invisible) {
              try { window.hcaptcha.execute(id); } catch { /* opsional */ }
            }
          } catch (e) {
            toIso({
              type: 'ERROR', code: 'hcaptcha-render-error',
              message: String(e && e.message || e),
            });
          }
          return;
        }
        if (n > 120) {
          clearInterval(pollTimer);
          pollTimer = null;
          toIso({ type: 'ERROR', code: 'script-blocked', message: 'hcaptcha tidak siap' });
        }
      }, 250);
    });
  }

  /** Tunggu API siap; `need` adalah nama metode yang harus sudah ada. */
  function whenApiReady(t, need, cb) {
    let n = 0;
    if (pollTimer) clearInterval(pollTimer);
    pollTimer = setInterval(() => {
      n += 1;
      const api = gcApi(t);
      if (api && typeof api[need] === 'function') {
        clearInterval(pollTimer);
        pollTimer = null;
        try { api.ready(() => cb(api)); } catch { cb(api); }
        return;
      }
      if (n > 160) {   // ~40 detik
        clearInterval(pollTimer);
        pollTimer = null;
        toIso({ type: 'ERROR', code: 'captcha-load-error', message: `${need} tidak tersedia` });
      }
    }, 250);
  }

  // ------------------------------------------------------------------ v3 ---
  function startV3() {
    setPrompt('Menyelesaikan reCAPTCHA v3 otomatis…');
    loadScript('www.google.com', task, (ok) => {
      if (!ok) return withFallback(() => startV3());
      whenApiReady(task, 'execute', (api) => {
        sendReady();
        const opts = task.action ? { action: task.action } : undefined;
        api.execute(task.siteKey, opts)
          .then(sendToken)
          .catch((e) => toIso({
            type: 'ERROR', code: 'execute-error', message: String(e && e.message || e),
          }));
      });
    });
  }

  // ------------------------------------------------------------------ v2 ---
  function startV2() {
    setPrompt('Selesaikan verifikasi di bawah ini.');
    loadScript('www.google.com', task, (ok) => {
      if (!ok) return withFallback(() => startV2());
      whenApiReady(task, 'render', (api) => {
        const host = targetEl();
        if (!host) return;
        host.innerHTML = '';            // cegah widget ganda
        let tries = 0;
        if (renderTimer) clearInterval(renderTimer);
        renderTimer = setInterval(() => {
          tries += 1;
          try {
            const invisible = task.size === 'invisible' || task.type === 'v2-invisible';
            const wid = api.render(host, {
              sitekey: task.siteKey,
              size: invisible ? 'invisible' : (task.size || 'normal'),
              theme: 'light',
              callback: sendToken,
              'error-callback': () => {
                setDot('err');
                toIso({
                  type: 'ERROR', code: 'captcha-load-error',
                  message: 'reCAPTCHA menolak render',
                });
              },
              'expired-callback': () => setDot(''),
            });

            rendered = true;
            clearInterval(renderTimer);
            renderTimer = null;

            // v2-invisible: render saja tidak menghasilkan token; harus execute.
            if (invisible) {
              try {
                const pr = api.execute(wid);
                if (pr && typeof pr.catch === 'function') {
                  pr.catch((e) => toIso({
                    type: 'ERROR', code: 'execute-error',
                    message: String(e && e.message || e),
                  }));
                }
              } catch (e) {
                toIso({
                  type: 'ERROR', code: 'execute-error',
                  message: String(e && e.message || e),
                });
              }
            }
          } catch (e) {
            if (tries > 60) {
              clearInterval(renderTimer);
              renderTimer = null;
              toIso({ type: 'ERROR', code: 'render-error', message: String(e && e.message || e) });
            }
          }
        }, 250);
      });
    });
  }

  /** Domain alternatif resmi bila google.com tidak dapat dimuat. */
  function withFallback(retry) {
    if (triedFallback) {
      // Kedua domain gagal dimuat: hampir selalu karena diblokir tracker/ad
      // blocker browser (mis. Shield Vivaldi) — bukan karena sitekey.
      toIso({
        type: 'ERROR', code: 'script-blocked',
        message: 'api.js diblokir (google.com & recaptcha.net gagal dimuat)',
      });
      return;
    }
    triedFallback = true;
    setPrompt('Mencoba domain alternatif reCAPTCHA…');
    loadScript('www.recaptcha.net', task, (ok) => {
      if (!ok) {
        toIso({
          type: 'ERROR', code: 'script-blocked',
          message: 'api.js diblokir pada kedua domain',
        });
        return;
      }
      retry();
    });
  }

  // Pantau kapan widget v2 benar-benar terpasang (iframe Google muncul).
  setInterval(() => {
    if (readySent) return;
    const host = targetEl();
    const fr = host && host.querySelector('iframe');
    if (fr && fr.getBoundingClientRect().height > 20) sendReady();
  }, 250);
})();
