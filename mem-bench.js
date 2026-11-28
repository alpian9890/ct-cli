'use strict';
/**
 * mem-bench.js — mengukur apakah browser aman di-standby 24/7.
 *
 * Yang diukur:
 *   1. RSS total seluruh process tree chrome (bukan hanya main)
 *   2. pertumbuhan RSS setelah N kali load halaman captcha (indikasi leak)
 *   3. waktu per load saat browser sudah hidup (warm)
 *
 * Jalankan: node mem-bench.js
 */
const { spawn } = require('child_process');
const http = require('http');
const fs = require('fs');

const CHROME = '/root/.browser/chrome-headless-shell';
const PORT = 9455;
const WEB_PORT = 9456;
const PROFILE = '/tmp/ct-mem-profile';
const TEST_KEY = '6LeIxAcTAAAAAJcZVRqyHh71UMIEGNQ_MXjiZKhI';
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
  return r.result ? r.result.value : undefined;
};

/** Jumlahkan RSS seluruh process tree yang berakar di pid. */
function treeRssMb(rootPid) {
  let total = 0;
  let count = 0;
  const entries = fs.readdirSync('/proc').filter((e) => /^\d+$/.test(e));
  const children = new Map();
  for (const e of entries) {
    try {
      const stat = fs.readFileSync(`/proc/${e}/stat`, 'utf8');
      const close = stat.lastIndexOf(')');
      const rest = stat.slice(close + 2).split(' ');
      const ppid = Number(rest[1]);
      if (!children.has(ppid)) children.set(ppid, []);
      children.get(ppid).push(Number(e));
    } catch {}
  }
  const stack = [rootPid];
  while (stack.length) {
    const p = stack.pop();
    try {
      const st = fs.readFileSync(`/proc/${p}/status`, 'utf8');
      const m = /VmRSS:\s+(\d+)\s+kB/.exec(st);
      if (m) { total += Number(m[1]) / 1024; count++; }
    } catch {}
    for (const c of children.get(p) || []) stack.push(c);
  }
  return { mb: Math.round(total), count };
}

function buildHtml(siteKey) {
  return `<!doctype html><html><head><meta charset="utf-8">
<script>
window.__ctToken=null;window.__ctLog=null;
function OnSubmit(t){window.__ctToken=t;window.__ctLog='token';}
function onloadCallback(){grecaptcha.ready(function(){grecaptcha.execute();});}
setTimeout(function(){var s=document.createElement('script');
s.src="https://www.google.com/recaptcha/api.js?onload=onloadCallback&render=onload";
document.head.appendChild(s);},150);
</script></head><body style="margin:0">
<div class="g-recaptcha" data-sitekey="${siteKey}" data-callback="OnSubmit" data-size="invisible"></div>
</body></html>`;
}

(async () => {
  const html = buildHtml(TEST_KEY);
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  await new Promise((r) => server.listen(WEB_PORT, '127.0.0.1', r));

  fs.rmSync(PROFILE, { recursive: true, force: true });
  const t0 = Date.now();
  const chrome = spawn(CHROME, [
    '--headless', '--disable-gpu', '--no-sandbox', '--disable-dev-shm-usage',
    '--js-flags=--max-old-space-size=256',
    `--remote-debugging-port=${PORT}`, `--user-data-dir=${PROFILE}`,
    `http://127.0.0.1:${WEB_PORT}/`,
  ], { stdio: 'ignore' });

  let target = null;
  for (let i = 0; i < 80; i++) {
    try {
      const list = await getJson(`http://127.0.0.1:${PORT}/json/list`);
      target = list.find((tt) => tt.type === 'page');
      if (target) break;
    } catch {}
    await wait(100);
  }
  console.log(`cold start (CDP siap): ${Date.now() - t0} ms`);
  await wait(1500);

  const cdp = await CDP.connect(target.webSocketDebuggerUrl);
  await cdp.send('Runtime.enable');

  const base = treeRssMb(chrome.pid);
  console.log(`RSS idle (setelah load awal): ${base.mb} MB (${base.count} proses)`);

  console.log('\n--- uji kebocoran: 15 kali load + ambil token ---');
  const samples = [];
  for (let i = 1; i <= 15; i++) {
    const t = Date.now();
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${WEB_PORT}/?n=${i}` });
    let tok = null;
    for (let k = 0; k < 300; k++) {
      tok = await evaluate(cdp, 'window.__ctToken || null');
      if (tok) break;
      await wait(100);
    }
    const rss = treeRssMb(chrome.pid);
    samples.push(rss.mb);
    if (i % 3 === 0 || i === 1) {
      console.log(`  #${String(i).padStart(2)} token=${tok ? 'ok' : 'GAGAL'} ${String(Date.now() - t).padStart(5)} ms  RSS=${rss.mb} MB (${rss.count} proc)`);
    }
  }

  const first = samples[2]; // setelah 3 load (stabil awal)
  const last = samples[samples.length - 1];
  console.log(`\nRSS setelah 3 load : ${first} MB`);
  console.log(`RSS setelah 15 load: ${last} MB`);
  console.log(`pertumbuhan        : ${last - first} MB (${(((last - first) / first) * 100).toFixed(1)}%)`);

  // cek health setelah idle
  await wait(3000);
  const idleRss = treeRssMb(chrome.pid);
  console.log(`RSS idle 3s        : ${idleRss.mb} MB`);

  cdp.close();
  chrome.kill('SIGKILL');
  server.close();
})().catch((e) => { console.error('ERROR', e.message); process.exit(1); });
