'use strict';
/**
 * token-test.js — uji flow token PERSIS seperti APK:
 *   data-size="invisible" + grecaptcha.execute()
 *
 * Dipakai untuk memastikan pipeline token benar sebelum masuk ct-cli.
 * Jalankan: node token-test.js <site_key> [page_url]
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');

const CHROME = '/root/.browser/chrome-headless-shell';
const PORT = 9444;
const WEB_PORT = 9445;
const PROFILE = '/tmp/ct-token-profile';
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
  if (r.exceptionDetails) return 'EXC:' + JSON.stringify(r.exceptionDetails.exception || {}).slice(0, 160);
  return r.result ? r.result.value : undefined;
};

function buildHtml(siteKey, domain) {
  return `<!doctype html><html><head><meta charset="utf-8">
<script>
  window.__ctToken=null; window.__ctLog=null; window.__ctErr=null;
  function log(s){ window.__ctLog=s; }
  function OnSubmit(t){ window.__ctToken=t; log('token'); }
  function OnError(){ log('captcha-load-error'); }
  function FrameLoadError(){ log('frame-load-error'); }
  function onloadCallback(){
    log('api-ready');
    try { grecaptcha.ready(function(){ grecaptcha.execute(); }); } catch(e){ window.__ctErr = e.message; }
  }
  setTimeout(function(){
    var s=document.createElement('script');
    s.src="https://${domain}/recaptcha/api.js?onload=onloadCallback&render=onload";
    s.onload=function(){log('script-onload')};
    s.onerror=s.onabort=FrameLoadError;
    document.head.appendChild(s);
  }, 200);
</script></head><body style="margin:0">
<div class="g-recaptcha" data-sitekey="${siteKey}" data-callback="OnSubmit"
     data-error-callback="OnError" data-size="invisible"></div>
</body></html>`;
}

(async () => {
  const siteKey = process.argv[2] || '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI';
  const html = buildHtml(siteKey, 'www.google.com');

  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => server.listen(WEB_PORT, '127.0.0.1', r));

  fs.rmSync(PROFILE, { recursive: true, force: true });
  const t0 = Date.now();
  const chrome = spawn(CHROME, [
    '--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    `http://127.0.0.1:${WEB_PORT}/`,
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 80; i++) {
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      target = list.find((t) => t.type === 'page');
      if (target) break;
    } catch {}
    await wait(100);
  }
  console.log(`CDP siap: ${Date.now() - t0} ms`);

  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');

  const t1 = Date.now();
  let token = null, lastLog = null;
  for (let i = 0; i < 300; i++) {
    token = await evaluate(cdp, 'window.__ctToken || null');
    const lg = await evaluate(cdp, 'window.__ctLog || null');
    if (lg !== lastLog) { lastLog = lg; console.log(`  log: ${lg}`); }
    if (token) break;
    if (lg === 'captcha-load-error' || lg === 'frame-load-error') break;
    await wait(100);
  }

  const dt = Date.now() - t1;
  if (typeof token === 'string' && token.length > 40) {
    console.log(`\n=== TOKEN OK === ${dt} ms, len=${token.length}`);
    console.log('prefix:', token.slice(0, 40));
  } else {
    console.log(`\n=== TOKEN GAGAL === ${dt} ms`);
    console.log('err:', await evaluate(cdp, 'window.__ctErr'));
    console.log('iframes:', await evaluate(cdp, 'document.querySelectorAll("iframe").length'));
  }

  cdp.close();
  chrome.kill('SIGKILL');
  server.close();
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
