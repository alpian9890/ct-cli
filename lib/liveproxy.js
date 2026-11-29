'use strict';
/**
 * liveproxy.js — widget reCAPTCHA ASLI di browser pengguna, origin asli.
 *
 * Setara 1:1 dengan WebView aplikasi ct-droid (baseUrl = page_url):
 *   - Browser membuka  http://<host>/?ct=...  lewat proxy lokal ini.
 *   - Origin halaman tetap  http://<host>  (sah untuk sitekey domain itu).
 *   - Panel + widget berada di SATU dokumen (first-party), seperti WebView.
 *   - Widget, checkbox, tile, tombol Next/Verify dirender Google apa adanya.
 *   - Klik/ketik pengguna langsung di halaman asli (bukan screenshot).
 *
 * Server proxy bersifat PERSISTEN: hidup selama aplikasi berjalan, dan tugas
 * aktif didaftarkan/dilepas lewat setTask()/clearTask(). Dengan begitu tidak ada
 * jeda antar tugas, dan PAC tidak perlu fallback ke DIRECT (yang bisa membuat
 * browser diam-diam memuat situs asli).
 *
 * Tanpa port 80, tanpa /etc/hosts, tanpa Fetch-intercept, tanpa screencast.
 */

const http = require('http');
const net = require('net');
const https = require('https');
const crypto = require('crypto');

function escHtml(s) {
  return String(s || '').replace(/[<>&"']/g, (c) => ({
    '<': '&lt;', '>': '&gt;', '&': '&amp;', '"': '&quot;', "'": '&#39;',
  }[c]));
}

/** Halaman lengkap: panel status + widget reCAPTCHA asli (first-party). */
function widgetHtml({ siteKey, size = 'normal', dark = false, prompt = '', host = '', panelUrl = '' }) {
  const bg = dark ? '#1b1b1b' : '#f5f6f8';
  const card = dark ? '#262626' : '#ffffff';
  const fg = dark ? '#e8e8e8' : '#111318';
  const sub = dark ? '#9aa0a6' : '#5f6570';
  const safeHost = escHtml(host);
  const safeSiteKey = escHtml(siteKey);
  const safeSize = escHtml(size);
  const safePanelUrl = escHtml(panelUrl);
  return `<!doctype html><html lang="id"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Verifikasi · ${safeHost}</title>
<style>
  *{box-sizing:border-box}
  body{margin:0;background:${bg};color:${fg};
       font:14px/1.45 -apple-system,system-ui,"Segoe UI",Roboto,sans-serif;
       display:flex;align-items:center;justify-content:center;min-height:100vh;padding:16px}
  .card{background:${card};border-radius:14px;padding:18px 18px 14px;width:100%;max-width:400px;
        box-shadow:0 6px 24px rgba(0,0,0,.10)}
  .hd{display:flex;align-items:center;gap:8px;margin-bottom:4px}
  .dot{width:8px;height:8px;border-radius:50%;background:#f5a623;flex:0 0 auto}
  .dot.ok{background:#1e9e5a}.dot.err{background:#d93025}
  h1{font-size:15px;margin:0;font-weight:650}
  .host{color:${sub};font-size:12px;margin:0 0 12px;word-break:break-all}
  #prompt{font-size:14px;font-weight:600;margin:0 0 10px;min-height:20px}
  #feedback{font-size:12px;color:#d93025;margin:0 0 8px;min-height:16px}
  #w{display:flex;justify-content:center;margin:6px 0 12px;min-height:78px}
  .row{display:flex;gap:8px}
  button{flex:1;padding:10px 12px;border-radius:9px;border:1px solid ${dark ? '#3a3a3a' : '#dfe3e8'};
         background:${dark ? '#303030' : '#fff'};color:${fg};font:inherit;font-weight:600;cursor:pointer}
  button:active{transform:translateY(1px)}
  .note{margin-top:10px;font-size:11px;color:${sub};text-align:center}
  .back{display:block;margin-top:8px;font-size:11.5px;color:#1a73e8;text-align:center;text-decoration:none}
</style></head><body>
<div class="card">
  <div class="hd"><span class="dot" id="dot"></span><h1>Verifikasi</h1></div>
  <p class="host">${safeHost}</p>
  <p id="prompt">${prompt ? escHtml(prompt) : 'Menyiapkan…'}</p>
  <p id="feedback"></p>
  <div id="w"><div class="g-recaptcha" id="gc"
       data-sitekey="${safeSiteKey}" data-size="${safeSize}" data-theme="light"
       data-callback="kirim" data-error-callback="gagal"
       data-expired-callback="kedaluwarsa"></div></div>
  <div class="row">
    <button id="skip">Lewati</button>
    <button id="reload">Muat ulang</button>
  </div>
  <div class="note">Selesaikan verifikasi di atas — hasil terkirim otomatis.</div>
  ${safePanelUrl ? `<a class="back" href="${safePanelUrl}">&larr; Kembali ke panel</a>` : ''}
</div>
<script>
window.__ct = { token:null, log:null, err:null };
var __panelUrl = ${JSON.stringify(panelUrl || '')};
var __returning = false;
var __hadTask = false;
function log(s){ window.__ct.log = s; }
function kembaliKePanel(){
  if (__returning) return;
  __returning = true;
  try {
    if (window.opener && !window.opener.closed) {
      try { window.opener.focus(); } catch (e) {}
      window.close();
    }
  } catch (e) {}
  if (__panelUrl) {
    setTimeout(function(){ location.replace(__panelUrl); }, 250);
  }
}
function kirim(t){
  window.__ct.token = t; log('token');
  document.getElementById('dot').className = 'dot ok';
  document.getElementById('prompt').textContent = 'Terverifikasi — mengirim jawaban…';
  try {
    fetch('/__ct/token', { method:'POST', body: JSON.stringify({ token:t }) })
      .then(function(){ setTimeout(kembaliKePanel, 250); })
      .catch(function(){ setTimeout(kembaliKePanel, 250); });
  } catch (e) { setTimeout(kembaliKePanel, 250); }
}
// Auto-render: api.js memindai .g-recaptcha sendiri, tanpa bootstrap
// render eksplisit (yang kadang menggantung tanpa memuat aset gstatic).
function gagal(){ log('captcha-load-error');
  document.getElementById('dot').className='dot err'; }
function kedaluwarsa(){ log('expired'); document.getElementById('dot').className='dot'; }

var __fallback = false;
function loadApi(domain){
  try {
    var s = document.createElement('script');
    s.src = "https://" + domain + "/recaptcha/api.js?hl=en";
    s.onload = function(){ log('script-onload'); };
    s.onerror = s.onabort = function(){
      gagal();
      if (!__fallback && typeof grecaptcha === 'undefined') {
        __fallback = true; loadApi('www.recaptcha.net');
      }
    };
    document.head.appendChild(s);
  } catch (e) { window.__ct.err = String(e && e.message || e); }
}
setTimeout(function(){ loadApi('www.google.com'); }, 80);

setTimeout(function(){
  if (!__fallback && typeof grecaptcha === 'undefined' && !window.__ct.token) {
    __fallback = true; log('fallback-ke-recaptcha.net'); loadApi('www.recaptcha.net');
  }
}, 12000);

// Pantau sampai widget benar-benar terpasang (iframe Google muncul).
var __done = false, __ticks = 0;
setInterval(function(){
  if (__done) return;
  __ticks += 1;
  var host = document.getElementById('w');
  var fr = host && host.querySelector('iframe');
  if (fr && fr.getBoundingClientRect().height > 20) {
    __done = true;
    log('rendered');
    document.getElementById('dot').className = 'dot';
    try { fetch('/__ct/ready', { method:'POST' }); } catch (e) {}
    return;
  }
  if (__ticks === 48) {   // ~12 detik
    var pr = document.getElementById('prompt');
    if (pr && !window.__ct.token) {
      pr.textContent = 'Memuat aset reCAPTCHA… bila terlalu lama, tekan "Muat ulang".';
    }
  }
}, 250);

// panel: ikuti status tugas dari solver
function poll(){
  fetch('/__ct/state').then(function(r){return r.json()}).then(function(s){
    if (s.state && s.state !== 'idle') __hadTask = true;
    if (s.prompt) document.getElementById('prompt').textContent = s.prompt;
    document.getElementById('feedback').textContent = s.feedback || '';
    if (s.state === 'selesai') {
      document.getElementById('dot').className='dot ok';
      setTimeout(kembaliKePanel, 400);
    }
    if (s.state === 'idle') {
      document.getElementById('prompt').textContent = 'Tugas sebelumnya sudah selesai. Menunggu tugas baru…';
      if (__hadTask || window.__ct.token) setTimeout(kembaliKePanel, 400);
    }
  }).catch(function(){});
}
setInterval(poll, 1200); poll();

document.getElementById('skip').addEventListener('click', function(){
  fetch('/__ct/action', { method:'POST', body: JSON.stringify({ type:'skip' }) })
    .then(function(){ setTimeout(kembaliKePanel, 250); })
    .catch(function(){ setTimeout(kembaliKePanel, 250); });
});
document.getElementById('reload').addEventListener('click', function(){
  location.reload();
});
</script></body></html>`;
}

/**
 * PAC: semua HTTP lewat proxy, tanpa fallback DIRECT.
 *
 * Tanpa "; DIRECT" browser tidak akan diam-diam memuat situs asli ketika
 * proxy sesaat tidak tersedia — kegagalan terlihat jelas, bukan menyesatkan.
 */
function pacFor(host, port) {
  return `function FindProxyForURL(url, host) {
  if (host === "localhost" || host === "127.0.0.1") return "DIRECT";
  if (url.substring(0, 8) === "https://") return "DIRECT";
  return "PROXY 127.0.0.1:${port}";
}`;
}

/** Ambil pathname dari req.url (proxy memakai URL absolut). */
function pathnameOf(req) {
  const raw = req.url || '/';
  if (raw.startsWith('http://') || raw.startsWith('https://')) {
    try { return new URL(raw).pathname || '/'; } catch { return '/'; }
  }
  const q = raw.indexOf('?');
  return q === -1 ? raw : raw.slice(0, q);
}

function readBody(req, cb) {
  let body = '';
  req.on('data', (c) => { body += c; if (body.length > 16384) req.destroy(); });
  req.on('end', () => cb(body));
}

/**
 * Server proxy persisten.
 * @param {{port?:number}} [o]
 */
function createLiveHub({ port = 8899 } = {}) {
  return new Promise((resolve, reject) => {
    let active = null;   // tugas yang sedang berjalan

    const server = http.createServer((req, res) => {
      const reqHost = String(req.headers.host || '').split(':')[0].toLowerCase();
      const path = pathnameOf(req);
      const t = active;
      const isTarget = !!t && (reqHost === t.host || reqHost === t.bare || reqHost === `www.${t.bare}`);

      // PAC selalu tersedia (proxy hidup selama aplikasi berjalan)
      if (path === '/proxy.pac') {
        res.writeHead(200, {
          'Content-Type': 'application/x-ns-proxy-autoconfig',
          'Cache-Control': 'no-store',
        });
        return res.end(pacFor(t ? t.host : '', server.address().port));
      }

      // status untuk panel & UI
      if (path === '/__ct/state') {
        let st = {};
        if (t && t.getState) { try { st = t.getState() || {}; } catch { /* abaikan */ } }
        res.writeHead(200, {
          'Content-Type': 'application/json',
          'Access-Control-Allow-Origin': '*',
          'Cache-Control': 'no-store',
        });
        return res.end(JSON.stringify({
          state: t ? t.state : 'idle',
          host: t ? t.host : null,
          probe: t ? t.probe : null,
          seen: t ? t.seen : false,
          ready: t ? !!t.ready : false,
          prompt: st.prompt || (t ? t.prompt : '') || '',
          feedback: st.feedback || '',
          button: st.button || 'Lewati',
        }));
      }

      // halaman captcha (panel + widget, first-party)
      if (isTarget && (path === '/' || path === '/index.html' || path === '/captcha')) {
        t.seen = true;
        if (t.state === 'menunggu') t.state = 'dimuat';
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          Pragma: 'no-cache',
        });
        return res.end(widgetHtml({
          siteKey: t.siteKey, size: t.size, dark: t.dark,
          prompt: t.prompt, host: t.host, panelUrl: t.panelUrl || '',
        }));
      }

      // token dari widget
      if (isTarget && path === '/__ct/token') {
        if (req.method === 'OPTIONS') {
          res.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': '*' });
          return res.end();
        }
        readBody(req, (body) => {
          let tok = null;
          try { tok = JSON.parse(body).token; } catch { /* abaikan */ }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end('{"ok":true}');
          if (tok && typeof tok === 'string' && tok.length > 20) {
            t.state = 'selesai';
            if (t.onToken) { try { t.onToken(tok); } catch { /* abaikan */ } }
          }
        });
        return;
      }

      // widget siap (dilaporkan halaman panel)
      if (isTarget && path === '/__ct/ready') {
        t.ready = true;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end('{"ok":true}');
      }

      // aksi dari panel (lewati)
      if (isTarget && path === '/__ct/action') {
        readBody(req, (body) => {
          let type = null;
          try { type = JSON.parse(body).type; } catch { /* abaikan */ }
          res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' });
          res.end('{"ok":true}');
          if (type && t.onAction) { try { t.onAction(type); } catch { /* abaikan */ } }
        });
        return;
      }

      forward(req, res);
    });

    /** Teruskan HTTP biasa ke tujuan aslinya. */
    function forward(req, res) {
      let opts;
      try {
        const abs = req.url.startsWith('http://') || req.url.startsWith('https://');
        const u = new URL(abs ? req.url : `http://${req.headers.host}${req.url}`);
        opts = {
          host: u.hostname,
          port: u.port || (u.protocol === 'https:' ? 443 : 80),
          path: u.pathname + u.search,
          method: req.method,
          headers: { ...req.headers },
        };
      } catch {
        res.writeHead(400); return res.end();
      }
      const mod = opts.port === 443 ? https : http;
      const up = mod.request(opts, (r) => {
        res.writeHead(r.statusCode || 502, r.headers);
        r.pipe(res);
      });
      up.on('error', () => { try { res.writeHead(502); res.end(); } catch { /* abaikan */ } });
      req.pipe(up);
    }

    // HTTPS: tunnel murni — Google tetap asli, tidak didekripsi.
    server.on('connect', (req, socket, head) => {
      const [h, p] = String(req.url || '').split(':');
      const up = net.connect(Number(p) || 443, h, () => {
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        up.write(head);
        up.pipe(socket);
        socket.pipe(up);
      });
      up.on('error', () => { try { socket.destroy(); } catch { /* abaikan */ } });
      socket.on('error', () => { try { up.destroy(); } catch { /* abaikan */ } });
    });

    server.on('error', reject);
    server.listen(port, '127.0.0.1', () => {
      const used = server.address().port;
      resolve({
        port: used,
        pacUrl: `http://127.0.0.1:${used}/proxy.pac`,
        pac: pacFor('', used),
        get task() { return active; },

        /** Daftarkan tugas aktif. */
        setTask({ host, siteKey, size = 'normal', dark = false, prompt = '', panelUrl = '', onToken, onAction, getState }) {
          const target = String(host || '').toLowerCase();
          const probe = crypto.randomBytes(9).toString('hex');
          active = {
            host: target,
            bare: target.replace(/^www\./, ''),
            siteKey, size, dark, prompt, panelUrl, onToken, onAction, getState,
            probe, seen: false, ready: false, state: 'menunggu',
          };
          return {
            host: target,
            port: used,
            probe,
            // cache-buster: cegah browser menyajikan versi situs asli dari cache
            url: `http://${target}/?ct=${probe}`,
            pacUrl: `http://127.0.0.1:${used}/proxy.pac`,
            get seen() { return active ? active.seen : false; },
            get ready() { return active ? !!active.ready : false; },
            get state() { return active ? active.state : 'idle'; },
          };
        },

        /** Lepaskan tugas aktif (proxy tetap hidup). */
        clearTask() { active = null; },

        stop() {
          return new Promise((r) => { try { server.close(() => r()); } catch { r(); } });
        },
      });
    });
  });
}

/**
 * Pembungkus lama: satu proxy untuk satu tugas (dipakai uji/alat lain).
 * Untuk aplikasi, pakai createLiveHub agar tidak ada jeda antar tugas.
 */
async function startLiveProxy({ host, siteKey, size, dark, prompt, onToken, onAction, getState, port = 0 }) {
  const hub = await createLiveHub({ port });
  const task = hub.setTask({ host, siteKey, size, dark, prompt, onToken, onAction, getState });
  return {
    ...task,
    hub,
    get state() { return task.state; },
    get seen() { return task.seen; },
    stop: async () => { hub.clearTask(); await hub.stop(); },
  };
}

module.exports = { createLiveHub, startLiveProxy, widgetHtml, pacFor };
