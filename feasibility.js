'use strict';
/**
 * feasibility.js — bukti: bisakah browser menghasilkan g-recaptcha-response
 * untuk widget yang sama seperti APK, tanpa mengubah apa pun?
 *
 * Strategi agar 1:1 dengan APK:
 *   - origin = page_url captcha (WebView memakai source={baseUrl: page_url})
 *     dilakukan dengan --host-resolver-rules=MAP <host> 127.0.0.1:<port>
 *   - HTML = template WebView asli dari APK
 *   - UA = UA yang diberikan server captcha
 *
 * Jalankan: node feasibility.js <page_url> <site_key> [ua]
 */
const { spawn } = require('child_process');
const http = require('http');
const net = require('net');

const CHROME = '/root/.browser/chrome-headless-shell';
const PORT = 9411;
const WEB_PORT = 9412;
const PROFILE = '/tmp/ct-feasibility-profile';

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

function getJson(url) {
  return new Promise((resolve, reject) => {
    http.get(url, (res) => {
      let d = '';
      res.on('data', (c) => (d += c));
      res.on('end', () => { try { resolve(JSON.parse(d)); } catch (e) { reject(e); } });
    }).on('error', reject);
  });
}

class CDP {
  constructor(ws) { this.ws = ws; this.id = 0; this.pending = new Map(); }
  static async connect(url) {
    const ws = new WebSocket(url);
    await new Promise((res, rej) => { ws.onopen = res; ws.onerror = rej; });
    const c = new CDP(ws);
    ws.onmessage = (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && c.pending.has(m.id)) {
        const p = c.pending.get(m.id);
        c.pending.delete(m.id);
        m.error ? p.reject(new Error(JSON.stringify(m.error))) : p.resolve(m.result);
      }
    };
    return c;
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch {} }
}

const evaluate = async (cdp, expression) => {
  const r = await cdp.send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (r.exceptionDetails) return 'EXC:' + JSON.stringify(r.exceptionDetails).slice(0, 200);
  return r.result ? r.result.value : undefined;
};

/** HTML WebView asli APK (evidence/13), dengan domain/sitekey terisi. */
function buildHtml({ siteKey, domain = 'www.google.com', dark = false }) {
  return `
      <html>
        <head>
            <script>
            function log(str) { window.__ctLog = str; console.log('CT:' + str); }
            function OnLoad() { log('frame-onload'); }
            function OnSubmit(token) { window.__ctToken = token; log('token:' + token); }
            function OnError() { log('captcha-load-error'); }
            function FrameLoadError() { log('frame-load-error'); }
            setTimeout(function(){
                const script = document.createElement('script')
                script.src = "https://${domain}/recaptcha/api.js?onload=onloadCallback&render=onload"
                script.onload = OnLoad
                script.onerror = script.onabort = FrameLoadError
                document.head.appendChild(script)
            }, 1000);
            function onloadCallback() {
                grecaptcha.ready(function () {
                    grecaptcha.execute();
                });
            };
            </script>
        </head>
        <body style="background-color: ${dark ? 'black' : ''}">
            <div class="g-recaptcha"
                data-sitekey="${siteKey}"
                data-callback="OnSubmit"
                data-error-callback="OnError"
                data-size="invisible"
                data-theme="${dark ? 'dark' : ''}"
            ></div>
        </body>
      </html>
  `;
}

(async () => {
  const pageUrl = process.argv[2] || 'http://mytrip.com';
  const siteKey = process.argv[3];
  const UA = process.argv[4] || 'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Mobile Safari/537.36';

  const host = new URL(pageUrl).hostname;
  const html = buildHtml({ siteKey });

  // --- server lokal yang menyajikan HTML di origin page_url -----------------
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => server.listen(WEB_PORT, '127.0.0.1', r));

  console.log(`[1] launch chrome, origin dipetakan ke ${host}`);
  const chrome = spawn(CHROME, [
    '--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    `--user-agent=${UA}`,
    `--host-resolver-rules=MAP ${host} 127.0.0.1:${WEB_PORT}`,
    `--disable-features=IsolateOrigins,site-per-process`,
    'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore'] });

  let target = null;
  for (let i = 0; i < 40; i++) {
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      target = list.find((t) => t.type === 'page');
      if (target) break;
    } catch {}
    await wait(250);
  }
  if (!target) { console.log('GAGAL: chrome tidak siap'); chrome.kill('SIGKILL'); server.close(); process.exit(1); }

  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Page.enable');
  await cdp.send('Runtime.enable');

  console.log(`[2] buka ${pageUrl} (origin asli)`);
  await cdp.send('Page.navigate', { url: pageUrl });
  await wait(2500);

  console.log('[3] tunggu widget & token (max 60s)');
  let token = null;
  for (let i = 0; i < 120; i++) {
    token = await evaluate(cdp, 'window.__ctToken || null');
    const logv = await evaluate(cdp, 'window.__ctLog || null');
    if (token) break;
    if (logv === 'captcha-load-error' || logv === 'frame-load-error') {
      console.log('    widget melaporkan:', logv);
      break;
    }
    await wait(500);
  }

  if (typeof token === 'string' && token.length > 40) {
    console.log(`\n=== HASIL: TOKEN DIPEROLEH ===`);
    console.log(`panjang=${token.length}`);
    console.log(`prefix=${token.slice(0, 40)}`);
  } else {
    console.log(`\n=== HASIL: BELUM ADA TOKEN ===`);
    console.log('state:', await evaluate(cdp, `JSON.stringify({
      log: window.__ctLog || null,
      grecaptcha: typeof grecaptcha,
      iframes: document.querySelectorAll('iframe').length,
      bodyLen: document.body ? document.body.innerHTML.length : 0
    })`));
  }

  cdp.close();
  chrome.kill('SIGKILL');
  server.close();
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
