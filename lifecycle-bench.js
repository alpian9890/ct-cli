'use strict';
/**
 * lifecycle-bench.js — mengukur biaya nyata browser untuk ct-cli.
 *
 * Uji:
 *   A. validasi pipeline: origin localhost + test-key resmi Google
 *      (6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI) -> harus dapat token
 *   B. cold start: waktu sampai CDP siap
 *   C. warm start: waktu render widget saat browser sudah hidup
 *   D. RSS browser hidup (idle)
 *
 * Jalankan: node lifecycle-bench.js
 */
const { spawn } = require('child_process');
const http = require('http');

const CHROME = '/root/.browser/chrome-headless-shell';
const PORT = 9433;
const WEB_PORT = 9434;
const PROFILE = '/tmp/ct-bench-profile';

const TEST_KEY = '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI'; // test key resmi Google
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
  if (r.exceptionDetails) return 'EXC';
  return r.result ? r.result.value : undefined;
};

function buildHtml(siteKey) {
  return `<!doctype html><html><head>
<script>
  window.__ctToken = null;
  window.__ctLog = null;
  function log(s){ window.__ctLog = s; }
  function OnSubmit(t){ window.__ctToken = t; log('token'); }
  function OnError(){ log('captcha-load-error'); }
  function FrameLoadError(){ log('frame-load-error'); }
  setTimeout(function(){
    var s=document.createElement('script');
    s.src="https://www.google.com/recaptcha/api.js?onload=onloadCallback&render=onload";
    s.onload=function(){log('script-onload')};
    s.onerror=s.onabort=FrameLoadError;
    document.head.appendChild(s);
  },300);
</script>
</head><body style="margin:0">
<div class="g-recaptcha" data-sitekey="${siteKey}" data-callback="OnSubmit"
     data-error-callback="OnError" data-size="normal"></div>
</body></html>`;
}

function rssOf(pid) {
  try {
    const s = require('fs').readFileSync(`/proc/${pid}/status`, 'utf8');
    const m = /VmRSS:\s+(\d+)\s+kB/.exec(s);
    return m ? Math.round(Number(m[1]) / 1024) : null;
  } catch { return null; }
}

(async () => {
  const html = buildHtml(TEST_KEY);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => server.listen(WEB_PORT, '127.0.0.1', r));

  // ---------- B. cold start ----------
  console.log('--- B. COLD START ---');
  require('fs').rmSync(PROFILE, { recursive: true, force: true });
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
  const tCdp = Date.now() - t0;
  console.log(`  CDP siap            : ${tCdp} ms`);

  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');

  // ---------- A. validasi pipeline ----------
  console.log('--- A. VALIDASI PIPELINE (test key resmi) ---');
  let token = null;
  const tA = Date.now();
  for (let i = 0; i < 120; i++) {
    token = await evaluate(cdp, 'window.__ctToken || null');
    if (token) break;
    const log = await evaluate(cdp, 'window.__ctLog || null');
    if (log === 'captcha-load-error' || log === 'frame-load-error') { console.log('  log:', log); break; }
    await wait(250);
  }
  const tTok = Date.now() - tA;
  if (typeof token === 'string' && token.length > 40) {
    console.log(`  TOKEN OK            : ya (len=${token.length}) dalam ${tTok} ms`);
  } else {
    console.log(`  TOKEN OK            : TIDAK (log=${await evaluate(cdp, 'window.__ctLog')}) dalam ${tTok} ms`);
  }

  // ---------- D. RAM chrome idle ----------
  const parentPid = chrome.pid;
  await wait(800);
  const rssParent = rssOf(parentPid);
  console.log('--- D. RSS ---');
  console.log(`  chrome main proses  : ${rssParent} MB`);

  // ---------- C. warm start: reload ----------
  console.log('--- C. WARM START (browser sudah hidup) ---');
  let warmTotal = 0;
  for (let k = 0; k < 3; k++) {
    const tw = Date.now();
    await cdp.send('Page.reload', { ignoreCache: false });
    let tok2 = null;
    for (let i = 0; i < 200; i++) {
      tok2 = await evaluate(cdp, 'window.__ctToken || null');
      if (tok2) break;
      await wait(100);
    }
    const dt = Date.now() - tw;
    warmTotal += dt;
    console.log(`  reload #${k + 1}            : ${dt} ms ${tok2 ? '(token ok)' : '(tanpa token)'}`);
  }
  console.log(`  rata-rata warm      : ${Math.round(warmTotal / 3)} ms`);

  cdp.close();
  chrome.kill('SIGKILL');
  server.close();
  console.log('--- selesai ---');
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
