'use strict';
/**
 * widget_main.js — berjalan di MAIN world halaman target.
 *
 * Merender reCAPTCHA asli (v2 / v2-invisible / v2-enterprise / v3) memakai
 * api.js Google, lalu melaporkan READY / TOKEN / ERROR ke content script
 * lewat window.postMessage.
 */

(function () {
  if (window.__ctExtWidgetInstalled) return;
  window.__ctExtWidgetInstalled = true;

  let task = null;
  let done = false;
  let triedFallback = false;

  const log = (s) => { window.__ctWidgetLog = s; };

  const toIso = (msg) => window.postMessage({ source: 'ct-ext-main', ...msg }, '*');

  const setPrompt = (t) => {
    const el = document.getElementById('ct-prompt');
    if (el) el.textContent = t;
  };

  const setDot = (cls) => {
    const d = document.getElementById('ct-dot');
    if (d) d.className = `ct-dot ${cls || ''}`.trim();
  };

  window.addEventListener('message', (e) => {
    if (e.source !== window) return;
    const d = e.data;
    if (!d || d.source !== 'ct-ext-iso') return;
    if (d.type === 'RENDER' && d.task) {
      task = d.task;
      render();
    }
  });

  // Minta tugas bila pesan RENDER terlewat (mis. urutan muat script).
  toIso({ type: 'HELLO' });

  function targetEl() {
    return document.getElementById('ct-widget');
  }

  function apiBase(t) {
    return t.enterprise ? 'enterprise.js' : 'api.js';
  }

  function loadScript(domain, t, cb) {
    const s = document.createElement('script');
    const file = apiBase(t);
    const q = t.isV3
      ? `?render=${encodeURIComponent(t.siteKey)}&hl=en`
      : '?render=explicit&hl=en';
    s.src = `https://${domain}/recaptcha/${file}${q}`;
    s.onload = () => { log('script-onload'); cb(true); };
    s.onerror = s.onabort = () => {
      log('script-error');
      cb(false);
    };
    document.head.appendChild(s);
  }

  function render() {
    if (!task || done) return;
    done = true;   // sekali render per dokumen

    if (task.isV3) {
      // v3: eksekusi otomatis, tanpa interaksi.
      setPrompt('Menyelesaikan reCAPTCHA v3 otomatis…');
      loadScript('www.google.com', task, (ok) => {
        if (!ok) return withFallback(task);
        whenReady(() => {
          try {
            const opts = task.action ? { action: task.action } : undefined;
            grecaptcha.ready(() => {
              grecaptcha.execute(task.siteKey, opts)
                .then((token) => {
                  setDot('ok');
                  setPrompt('Terverifikasi');
                  toIso({ type: 'TOKEN', token });
                })
                .catch((e) => toIso({ type: 'ERROR', code: 'execute-error', message: String(e && e.message || e) }));
            });
          } catch (e) {
            toIso({ type: 'ERROR', code: 'execute-error', message: String(e && e.message || e) });
          }
        });
      });
      return;
    }

    // v2: widget interaktif
    setPrompt('Selesaikan verifikasi di bawah ini.');
    loadScript('www.google.com', task, (ok) => {
      if (!ok) return withFallback(task);
      whenReady(() => {
        let tries = 0;
        const iv = setInterval(() => {
          tries += 1;
          try {
            grecaptcha.render(targetEl(), {
              sitekey: task.siteKey,
              size: task.size || 'normal',
              theme: 'light',
              callback: (token) => {
                setDot('ok');
                setPrompt('Terverifikasi');
                toIso({ type: 'TOKEN', token });
              },
              'error-callback': () => {
                setDot('err');
                toIso({ type: 'ERROR', code: 'captcha-load-error', message: 'reCAPTCHA menolak render' });
              },
              'expired-callback': () => setDot(''),
            });
            clearInterval(iv);
          } catch (e) {
            // grecaptcha ada sebelum siap penuh; ulangi sebentar.
            if (tries > 60) {
              clearInterval(iv);
              toIso({ type: 'ERROR', code: 'render-error', message: String(e && e.message || e) });
            }
          }
        }, 250);
      });
    });
  }

  /** Domain alternatif resmi bila google.com tidak dapat dimuat. */
  function withFallback(t) {
    if (triedFallback) {
      toIso({ type: 'ERROR', code: 'captcha-load-error', message: 'api.js gagal dimuat' });
      return;
    }
    triedFallback = true;
    setPrompt('Mencoba domain alternatif reCAPTCHA…');
    loadScript('www.recaptcha.net', t, (ok) => {
      if (!ok) {
        toIso({ type: 'ERROR', code: 'captcha-load-error', message: 'api.js gagal dimuat' });
        return;
      }
      done = false;
      render();
    });
  }

  /** Tunggu grecaptcha siap, lalu panggil cb. */
  function whenReady(cb) {
    let n = 0;
    const iv = setInterval(() => {
      n += 1;
      if (typeof grecaptcha !== 'undefined' && grecaptcha) {
        clearInterval(iv);
        try { grecaptcha.ready(() => cb()); } catch { cb(); }
        return;
      }
      if (n > 120) {
        clearInterval(iv);
        toIso({ type: 'ERROR', code: 'captcha-load-error', message: 'grecaptcha tidak muncul' });
      }
    }, 250);
  }

  // Pantau kapan widget benar-benar terpasang (iframe Google muncul).
  let announced = false;
  setInterval(() => {
    if (announced) return;
    const host = targetEl();
    const fr = host && host.querySelector('iframe');
    if (fr && fr.getBoundingClientRect().height > 20) {
      announced = true;
      setDot('');
      toIso({ type: 'READY' });
    }
  }, 250);
})();
