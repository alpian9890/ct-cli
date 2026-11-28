'use strict';
/**
 * captcha.js — tampilkan captcha di terminal, user mengerjakan manual.
 *
 * Temuan penting (lihat ../analysis/REPORT-2.md):
 *   sitekey dari server CT adalah reCAPTCHA **v2 checkbox**, bukan invisible.
 *   size=invisible -> "captcha-load-error"; size=normal -> widget hidup.
 *
 * Alur:
 *   v3      : token otomatis (tanpa klik)
 *   v2      : tampilkan gambar -> user ketik 0 untuk klik checkbox ->
 *             bila muncul grid, user ketik nomor kotak -> submit
 *
 * Tidak ada pemecahan otomatis: keputusan klik sepenuhnya dari user.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const readline = require('readline');
const renderer = require('./render');
const input = require('./lib/input');

// warna ANSI: C.dim(text) -> teks berwarna, C.reset -> kode reset
const wrap = (code) => (text) => `\x1b[${code}m${text}\x1b[0m`;
const C = {
  reset: '\x1b[0m',
  dim: wrap(2), bold: wrap(1), green: wrap(32), red: wrap(31),
  yellow: wrap(33), cyan: wrap(36),
};
const waitMs = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// render terminal
// ---------------------------------------------------------------------------

/** Renderer selalu tersedia: implementasi JS murni tanpa dependensi. */
function haveDisplayRenderer() {
  return true;
}

function showImage(file, rows = 0, cols = 0) {
  try {
    const out = rows > 0 && cols > 0
      ? renderer.showFile(file, { rows, cols })
      : renderer.showFile(file);
    process.stdout.write(out + '\n');
    return true;
  } catch (e) {
    // fallback: tanpa warna (mis. terminal tidak mendukung)
    try {
      const out = rows > 0 && cols > 0
        ? renderer.showFile(file, { rows, cols, color: false })
        : renderer.showFile(file, { color: false });
      process.stdout.write(out + '\n');
      return true;
    } catch (e2) {
      console.log(`  [render gagal — buka manual: ${file}]`);
      return false;
    }
  }
}

/**
 * Ajukan pertanyaan ke pengguna lewat hub input.
 * Mengembalikan { type, value }:
 *   type='answer' -> value adalah teks jawaban
 *   type='hint'   -> value adalah isyarat dari slash command (skip/reload)
 *   type='cancel' -> pengguna menekan Esc/Ctrl+C
 */
async function ask(question) {
  const r = await input.question(question);
  if (r.type === 'answer') return r.value;
  return r; // { type:'hint'|'cancel', value }
}

/** Normalisasi hasil ask() menjadi string untuk kode lama. */
function asText(r) {
  return typeof r === 'string' ? r : '';
}

function saveShot(b64, name) {
  return renderer.savePng(b64, name);
}

/** Screenshot hanya area widget anchor (bukan seluruh halaman). */
async function shotWidget(cdp) {
  const anchor = await findFrame(cdp, '/recaptcha/api2/anchor').catch(() => null);
  const off = await frameOffset(cdp, anchor?.id || null, 'anchor');
  const clip = off && off.w > 0
    ? { x: Math.max(0, off.x - 6), y: Math.max(0, off.y - 6), width: Math.min(320, off.w + 12), height: Math.min(160, off.h + 12), scale: 2 }
    : { x: 0, y: 0, width: 320, height: 120, scale: 2 };
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip });
  return saveShot(shot.data, 'widget');
}

// ---------------------------------------------------------------------------
// HTML widget (struktur sama dengan WebView APK, ukuran bisa normal)
// ---------------------------------------------------------------------------

function widgetHtml({ siteKey, size = 'normal', domain = 'www.google.com', dark = false }) {
  return `<!doctype html><html><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<script>
window.__ct = { token:null, log:null, err:null, size:${JSON.stringify(size)} };
function log(s){ window.__ct.log = s; }
function onloadCallback(){
  log('api-ready');
  try {
    grecaptcha.render(document.getElementById('w'), {
      sitekey: ${JSON.stringify(siteKey)},
      size: ${JSON.stringify(size)},
      theme: 'light',
      callback: function(t){ window.__ct.token = t; log('token'); },
      'error-callback': function(){ log('captcha-load-error'); },
      'expired-callback': function(){ log('expired'); }
    });
    log('rendered');
  } catch (e) { window.__ct.err = String(e && e.message || e); }
}
setTimeout(function(){
  var s = document.createElement('script');
  s.src = "https://${domain}/recaptcha/api.js?onload=onloadCallback&render=explicit";
  s.onload = function(){ log('script-onload'); };
  s.onerror = s.onabort = function(){ log('frame-load-error'); };
  document.head.appendChild(s);
}, 200);
</script></head>
<body style="margin:0;background:${dark ? '#222' : '#fff'}">
<div id="w" style="display:inline-block;margin:8px"></div>
</body></html>`;
}

// ---------------------------------------------------------------------------
// helper CDP
// ---------------------------------------------------------------------------

/** Cari frameId yang URL-nya mengandung potongan tertentu. */
async function findFrame(cdp, urlPart) {
  const tree = await cdp.send('Page.getFrameTree');
  const walk = (n) => {
    if (n.frame.url.includes(urlPart)) return n.frame;
    for (const c of n.childFrames || []) {
      const r = walk(c);
      if (r) return r;
    }
    return null;
  };
  return walk(tree.frameTree);
}

/** Hitung koordinat pusat elemen di dalam frame (CSS px, absolut halaman). */
async function elementCenter(cdp, frameId, selector) {
  const doc = await cdp.send('DOM.getDocument', { depth: -1, pierce: true });
  // cari node yang cocok di frame tsb
  const search = async (nodeId) => {
    const r = await cdp.send('DOM.querySelectorAll', { nodeId, selector }).catch(() => ({ nodeIds: [] }));
    return r.nodeIds || [];
  };
  let ids = [];
  // telusuri dokumen mencari frameId
  const frames = await cdp.send('DOM.getFrameOwner', { frameId }).catch(() => null);
  if (frames && frames.backendNodeId) {
    const node = await cdp.send('DOM.pushNodesByBackendIdsToFrontend', { backendNodeIds: [frames.backendNodeId] }).catch(() => null);
    const ownerId = node && node.nodeIds && node.nodeIds[0];
    const child = ownerId ? await cdp.send('DOM.describeNode', { nodeId: ownerId, depth: 1 }).catch(() => null) : null;
    const docId = child?.node?.contentDocument?.nodeId;
    if (docId) ids = await search(docId);
  }
  if (!ids.length) {
    ids = await search(doc.root.nodeId);
  }
  if (!ids.length) return null;
  const box = await cdp.send('DOM.getBoxModel', { nodeId: ids[0] }).catch(() => null);
  if (!box) return null;
  // konversi ke koordinat viewport
  const q = box.model.content;
  const x = (q[0] + q[4]) / 2;
  const y = (q[1] + q[5]) / 2;
  const offset = await frameOffset(cdp, frameId);
  return { x: x + offset.x, y: y + offset.y };
}

/**
 * Offset iframe relatif ke viewport halaman utama.
 *
 * Strategi (berurutan):
 *   1. DOM.getFrameOwner (butuh DOM.getDocument lebih dulu) + getBoxModel
 *   2. cocokkan <iframe> berdasarkan potongan src ('anchor' / 'bframe')
 *   3. iframe terbesar yang terlihat
 *
 * Versi lama memakai f.contentWindow yang melempar SecurityError pada
 * iframe cross-origin, sehingga offset selalu 0 -> screenshot putih.
 */
async function frameOffset(cdp, frameId, kind = null) {
  // --- 1) jalur DOM ------------------------------------------------------
  if (frameId) {
    try {
      const owner = await cdp.send('DOM.getFrameOwner', { frameId }).catch(() => null);
      if (owner?.backendNodeId != null) {
        // "Document needs to be requested first" -> minta dokumen dulu
        await cdp.send('DOM.getDocument', { depth: 0 }).catch(() => {});
        const p = await cdp.send('DOM.pushNodesByBackendIdsToFrontend', {
          backendNodeIds: [owner.backendNodeId],
        }).catch(() => null);
        const nid = p?.nodeIds?.[0];
        if (nid) {
          const box = await cdp.send('DOM.getBoxModel', { nodeId: nid }).catch(() => null);
          const q = box?.model?.content;
          if (q && q[4] - q[0] > 0) {
            return { x: q[0], y: q[1], w: q[4] - q[0], h: q[5] - q[1] };
          }
        }
      }
    } catch { /* lanjut ke fallback */ }
  }

  // --- 2 & 3) cocokkan iframe lewat src / luas ---------------------------
  const res = await cdp.send('Runtime.evaluate', {
    expression: `(() => {
      const list = [];
      for (const f of document.querySelectorAll('iframe')) {
        const r = f.getBoundingClientRect();
        list.push({ src: f.src || '', x: r.left + window.scrollX, y: r.top + window.scrollY,
                    w: r.width, h: r.height });
      }
      const kind = ${JSON.stringify(kind)};
      let pick = null;
      if (kind) {
        pick = list.find((v) => v.src.includes('/recaptcha/api2/' + kind)) || null;
      }
      if (!pick) {
        // pilih yang terlihat (bukan offscreen) dan paling besar
        const visible = list.filter((v) => v.w >= 20 && v.h >= 20 && v.y > -5000);
        visible.sort((a, b) => b.w * b.h - a.w * a.h);
        pick = visible[0] || null;
      }
      return pick ? JSON.stringify({ x: pick.x, y: pick.y, w: pick.w, h: pick.h }) : null;
    })()`,
    returnByValue: true,
  }).catch(() => null);

  try {
    const v = JSON.parse(res?.value);
    if (v) return v;
  } catch {}
  return { x: 0, y: 0, w: 0, h: 0 };
}

async function clickAt(cdp, x, y) {
  for (const type of ['mousePressed', 'mouseReleased']) {
    await cdp.send('Input.dispatchMouseEvent', {
      type, x: Math.round(x), y: Math.round(y), button: 'left', clickCount: 1,
    });
  }
}

/** Dokumen (nodeId) di dalam frame tertentu. */
async function frameDocId(cdp, frameId) {
  const owner = await cdp.send('DOM.getFrameOwner', { frameId }).catch(() => null);
  if (!owner?.backendNodeId) return null;
  const p = await cdp.send('DOM.pushNodesByBackendIdsToFrontend', {
    backendNodeIds: [owner.backendNodeId],
  }).catch(() => null);
  const nid = p?.nodeIds?.[0];
  if (!nid) return null;
  const d = await cdp.send('DOM.describeNode', { nodeId: nid, depth: 1 }).catch(() => null);
  return d?.node?.contentDocument?.nodeId || null;
}

/** Daftar tile grid di bframe: jumlah baris/kolom/kotak + bbox tabel. */
async function gridTiles(cdp) {
  const bf = await findFrame(cdp, '/recaptcha/api2/bframe');
  if (!bf) return null;
  const docId = await frameDocId(cdp, bf.id);
  if (!docId) return null;

  const table = await cdp.send('DOM.querySelector', { nodeId: docId, selector: 'table' }).catch(() => null);
  if (!table?.nodeId) return null;

  const cells = await cdp.send('DOM.querySelectorAll', { nodeId: docId, selector: 'table td' }).catch(() => null);
  const rows = await cdp.send('DOM.querySelectorAll', { nodeId: docId, selector: 'table tr' }).catch(() => null);

  const box = await cdp.send('DOM.getBoxModel', { nodeId: table.nodeId }).catch(() => null);
  const off = await frameOffset(cdp, bf.id);
  const q = box?.model?.content;
  return {
    n: cells?.nodeIds?.length || 0,
    rows: rows?.nodeIds?.length || 3,
    cols: rows?.nodeIds?.length
      ? Math.max(1, Math.round((cells?.nodeIds?.length || 9) / rows.nodeIds.length))
      : 3,
    box: q ? { x: q[0] + off.x, y: q[1] + off.y, w: q[4] - q[0], h: q[5] - q[1] } : null,
  };
}

// ---------------------------------------------------------------------------
// solver utama
// ---------------------------------------------------------------------------

/**
 * Buka widget captcha untuk page_url & site_key, kembalikan token.
 * @param {object} opts
 * @param {'v2'|'v3'} opts.mode
 */
/**
 * Baca pertanyaan tantangan (mis. "Select all images with traffic lights")
 * dan info grid dari bframe.
 */
async function challengeInfo(cdp) {
  const bf = await findFrame(cdp, '/recaptcha/api2/bframe');
  if (!bf) return null;
  const docId = await frameDocId(cdp, bf.id);
  if (!docId) return null;

  // --- pertanyaan -----------------------------------------------------
  let prompt = null;
  for (const sel of ['div.rc-imageselect-desc-wrapper', 'div.rc-imageselect-desc', '#rc-imageselect']) {
    const n = await cdp.send('DOM.querySelector', { nodeId: docId, selector: sel }).catch(() => null);
    if (!n?.nodeId) continue;
    const html = await cdp.send('DOM.getOuterHTML', { nodeId: n.nodeId }).catch(() => null);
    if (!html?.outerHTML) continue;
    const txt = stripTags(html.outerHTML);
    if (txt) { prompt = txt; break; }
  }

  // --- grid -----------------------------------------------------------
  const table = await cdp.send('DOM.querySelector', { nodeId: docId, selector: 'table' }).catch(() => null);
  if (!table?.nodeId) return { frameId: bf.id, prompt, grid: null };

  const cells = await cdp.send('DOM.querySelectorAll', { nodeId: docId, selector: 'table td' }).catch(() => null);
  const rowsQ = await cdp.send('DOM.querySelectorAll', { nodeId: docId, selector: 'table tr' }).catch(() => null);
  const n = cells?.nodeIds?.length || 0;
  const rows = rowsQ?.nodeIds?.length || 3;
  const cols = n && rows ? Math.round(n / rows) : 3;

  const box = await cdp.send('DOM.getBoxModel', { nodeId: table.nodeId }).catch(() => null);
  const off = await frameOffset(cdp, bf.id);
  const q = box?.model?.content;
  const gridBox = q
    ? { x: q[0] + off.x, y: q[1] + off.y, w: q[4] - q[0], h: q[5] - q[1] }
    : null;

  // pesan salah / instruksi tambahan
  let feedback = null;
  const fb = await cdp.send('DOM.querySelector', {
    nodeId: docId, selector: '.rc-imageselect-incorrect-response, .rc-imageselect-error-select-more, .rc-imageselect-error-dynamic-more',
  }).catch(() => null);
  if (fb?.nodeId) {
    const h = await cdp.send('DOM.getOuterHTML', { nodeId: fb.nodeId }).catch(() => null);
    if (h?.outerHTML) {
      const t = stripTags(h.outerHTML);
      if (t) feedback = t;
    }
  }

  return { frameId: bf.id, prompt, feedback, grid: { n, rows, cols, box: gridBox } };
}

/**
 * Ambil hanya kalimat perintah inti dari prompt reCAPTCHA, buang instruksi
 * boilerplate yang selalu ada ("Click verify once there are none left", dst).
 */
function mainPrompt(raw) {
  if (!raw) return null;
  let t = String(raw);
  // potong pada instruksi boilerplate pertama
  const cutAt = [
    'click verify once there are none left',
    'if there are none, click skip',
    'if there are none',
    'click skip',
    'please try again',
    'please select all matching images',
    'please also check the new images',
    'please select around the object',
    'verify',
  ];
  const lower = t.toLowerCase();
  let cut = t.length;
  for (const b of cutAt) {
    const i = lower.indexOf(b);
    if (i > 0 && i < cut) cut = i;
  }
  t = t.slice(0, cut);
  // buang sisa tanda baca menggantung
  return t.replace(/[\s.:;,]+$/, '').trim() || String(raw).trim();
}

/** Buang tag HTML dan decode entity dasar. */
function stripTags(html) {
  return String(html)
    .replace(/<br\s*\/?>/gi, ' ')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&nbsp;/g, ' ')
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/\s+/g, ' ')
    .trim();
}

/** Klik checkbox "I'm not a robot" di anchor frame (otomatis, dengan retry). */
async function clickCheckbox(cdp, { timeoutMs = 15000 } = {}) {
  const t0 = Date.now();
  while (Date.now() - t0 < timeoutMs) {
    // 1) coba lewat DOM di dalam frame anchor
    const anchor = await findFrame(cdp, '/recaptcha/api2/anchor');
    if (anchor) {
      for (const sel of ['#recaptcha-anchor', '.recaptcha-checkbox-border', '.recaptcha-checkbox']) {
        const c = await elementCenter(cdp, anchor.id, sel);
        if (c) { await clickAt(cdp, c.x, c.y); return true; }
      }
      // 2) fallback: klik pada posisi checkbox relatif iframe
      const off = await frameOffset(cdp, anchor.id);
      if (off.w > 0) { await clickAt(cdp, off.x + 30, off.y + 30); return true; }
    }
    await waitMs(400);
  }
  return false;
}

/** Screenshot area grid tantangan. */
async function shotGrid(cdp, box) {
  const clip = box
    ? { x: Math.max(0, box.x - 4), y: Math.max(0, box.y - 4), width: box.w + 8, height: box.h + 8, scale: 2 }
    : undefined;
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png', clip });
  return saveShot(shot.data, 'challenge');
}

/**
 * Buka widget captcha untuk page_url & site_key, kembalikan token.
 *
 * v2: checkbox diklik OTOMATIS, lalu pertanyaan + grid ditampilkan ke user.
 * v3: token otomatis tanpa interaksi.
 */
async function solveInBrowser(pool, { pageUrl, siteKey, userAgent, mode = 'v2', widgetSize = null, timeoutMs = 120000 }) {
  const cdp = await pool.acquire({ userAgent });

  if (userAgent) {
    try { await cdp.send('Network.setUserAgentOverride', { userAgent }); } catch {}
  }

  // DOM domain wajib aktif agar DOM.getFrameOwner/describeNode bekerja
  await cdp.send('DOM.enable').catch(() => {});
  await cdp.send('Fetch.enable', {
    patterns: [{ urlPattern: '*', resourceType: 'Document', requestStage: 'Request' }],
  });

  const u = new URL(pageUrl);
  const origin = `${u.protocol}//${u.host}`;
  let fulfilled = false;
  const initialSize = widgetSize || (mode === 'v3' ? 'invisible' : 'normal');
  let currentHtml = widgetHtml({ siteKey, size: initialSize });

  cdp.onEvent = async (method, params) => {
    if (method !== 'Fetch.requestPaused') return;
    const url = params.request.url;
    const isOurs = params.resourceType === 'Document'
      && !fulfilled
      && (url === origin || url === `${origin}/` || url.startsWith(`${origin}/?`));
    try {
      if (isOurs) {
        fulfilled = true;
        await cdp.send('Fetch.fulfillRequest', {
          requestId: params.requestId,
          responseCode: 200,
          responseHeaders: [
            { name: 'Content-Type', value: 'text/html; charset=utf-8' },
            { name: 'Cache-Control', value: 'no-store' },
          ],
          body: Buffer.from(currentHtml, 'utf8').toString('base64'),
        });
      } else {
        await cdp.send('Fetch.continueRequest', { requestId: params.requestId });
      }
    } catch { /* sudah selesai */ }
  };

  const state = async () => JSON.parse(await cdp.evaluate('JSON.stringify(window.__ct || {})') || '{}');

  // --- fase 1: muat widget ------------------------------------------------
  await cdp.send('Page.navigate', { url: `${origin}/` });
  let st = {};
  for (let i = 0; i < 100; i++) {
    st = await state();
    if (st.log === 'captcha-load-error' && mode === 'v3' && !widgetSize) {
      fulfilled = false;
      currentHtml = widgetHtml({ siteKey, size: 'normal' });
      mode = 'v2';
      await cdp.send('Page.navigate', { url: `${origin}/?retry=1` });
      await waitMs(500);
      continue;
    }
    if (st.log === 'frame-load-error') return { error: 'frame-load-error', mode };
    if (st.log === 'rendered' || st.token) break;
    await waitMs(300);
  }
  if (st.token) { pool.noteToken(); return { token: st.token, mode }; }

  // --- fase 2: v3 otomatis -------------------------------------------------
  if (mode === 'v3') {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      st = await state();
      if (st.token) { pool.noteToken(); return { token: st.token, mode }; }
      if (st.log === 'captcha-load-error') return { error: 'captcha-load-error', mode };
      await waitMs(400);
    }
    return { error: 'timeout', mode };
  }

  // --- fase 3: v2 — klik checkbox OTOMATIS --------------------------------
  console.log('\n  ' + C.dim('reCAPTCHA v2 — checkbox diklik otomatis...'));
  await clickCheckbox(cdp);

  // tunggu tantangan muncul (grid) atau token langsung
  let info = null;
  for (let i = 0; i < 30; i++) {
    st = await state();
    if (st.token) { pool.noteToken(); return { token: st.token, mode }; }
    info = await challengeInfo(cdp);
    if (info?.grid?.n) break;
    await waitMs(400);
  }

  // --- fase 4: loop tantangan (bisa multi-ronde) --------------------------
  const deadline = Date.now() + timeoutMs;
  let round = 0;

  while (Date.now() < deadline) {
    st = await state();
    if (st.token) { pool.noteToken(); return { token: st.token, mode }; }
    if (st.log === 'captcha-load-error') return { error: 'captcha-load-error', mode };

    info = await challengeInfo(cdp);
    if (!info?.grid?.n) {
      // belum ada grid: beri kesempatan, lalu tampilkan widget
      await waitMs(700);
      const retry = await challengeInfo(cdp);
      if (!retry?.grid?.n) {
        const wf = await shotWidget(cdp);
        console.log('  ' + C.yellow('Belum ada tantangan gambar. Widget saat ini:'));
        showImage(wf);
        const r0 = await ask("  [Enter] cek lagi · 0 = klik checkbox · s = skip > ");
        if (r0 && r0.type === 'hint') {
          if (r0.value === 'stop') return { stopped: true, mode };
          if (r0.value === 'skip') return { skipped: true, mode };
          if (r0.value === 'reload') continue;
        }
        if (r0 && r0.type === 'cancel') return { skipped: true, mode };
        const ans = asText(r0).trim();
        if (ans.toLowerCase() === 's') return { skipped: true, mode };
        if (ans === '0') {
          const clicked = await clickCheckbox(cdp, { timeoutMs: 5000 });
          console.log(clicked ? C.dim('  checkbox diklik ulang...') : C.red('  checkbox tidak ditemukan'));
          await waitMs(2500);
        }
        continue;
      }
      info = retry;
    }

    round += 1;
    const g = info.grid;
    const file = await shotGrid(cdp, g.box);

    console.log('\n' + C.bold('='.repeat(64)) + C.reset);
    if (info.prompt) {
      const q = mainPrompt(info.prompt) || info.prompt;
      console.log(C.cyan(' PERTANYAAN: ') + C.bold(q) + C.reset);
    } else {
      console.log(C.cyan(' PERTANYAAN: ') + C.dim('(tidak terbaca — lihat gambar)'));
    }
    console.log(C.dim(` Grid ${g.rows}x${g.cols} = ${g.n} kotak · ronde ${round}`) + C.reset);
    if (info.feedback) console.log(C.red(` Server: ${info.feedback}`) + C.reset);
    console.log(C.bold('='.repeat(64)) + C.reset);

    showImage(file, g.rows, g.cols);

    console.log(`  ketik nomor kotak (1..${g.n}), pisah spasi. contoh: 1 3 5`);
    console.log(`  0 = klik ulang checkbox "I'm not a robot" (bila auto-click gagal)`);
    console.log(`  r = gambar baru (reload) · s = lewati tugas ini`);

    const rIn = await ask('> ');

    // isyarat dari slash command saat menunggu input
    if (rIn && rIn.type === 'hint') {
      if (rIn.value === 'stop') return { stopped: true, mode };
      if (rIn.value === 'skip') {
        console.log(C.dim('  /skip diterima'));
        return { skipped: true, mode };
      }
      if (rIn.value === 'reload') {
        const okR = await clickReload(cdp, info.frameId);
        console.log(okR ? C.dim('  /reload: gambar baru dimuat') : C.red('  tombol reload tidak ditemukan'));
        await waitMs(2500);
        round -= 1;
        continue;
      }
    }
    if (rIn && rIn.type === 'cancel') return { skipped: true, mode };

    const ans = asText(rIn).trim();
    if (ans.toLowerCase() === 's') return { skipped: true, mode };

    // 0: klik ulang checkbox secara manual
    if (ans === '0') {
      const clicked = await clickCheckbox(cdp, { timeoutMs: 5000 });
      console.log(clicked ? C.dim('  checkbox diklik ulang...') : C.red('  checkbox tidak ditemukan'));
      await waitMs(2500);
      round -= 1; // bukan ronde jawaban
      continue;
    }

    // r: minta gambar tantangan baru lalu tampilkan ulang
    if (ans.toLowerCase() === 'r') {
      const okReload = await clickReload(cdp, info.frameId);
      console.log(okReload ? C.dim('  memuat gambar baru...') : C.red('  tombol reload tidak ditemukan'));
      await waitMs(2500);
      round -= 1;
      continue;
    }

    let nums = [];
    if (ans !== '0' && ans !== '') {
      nums = ans.split(/[\s,]+/).filter(Boolean).map(Number);
      if (nums.some((x) => !Number.isInteger(x) || x < 1 || x > g.n)) {
        console.log(C.red(`  input tidak valid (1..${g.n}). ulangi.`) + C.reset);
        round -= 1;
        continue;
      }
    }

    await clickTiles(cdp, info.frameId, nums);
    await waitMs(500);
    await clickVerify(cdp, info.frameId);

    // tunggu hasil ronde: token / tantangan baru / pesan salah
    const rstart = Date.now();
    let settled = false;
    while (Date.now() - rstart < 12000) {
      st = await state();
      if (st.token) { pool.noteToken(); return { token: st.token, mode }; }
      const chk = await challengeInfo(cdp);
      if (!chk?.grid?.n) { settled = true; break; }
      // ronde baru muncul bila nomor kotak berubah / prompt berubah
      if (chk.feedback) { settled = true; break; }
      await waitMs(500);
    }
    if (settled) {
      const chk = await challengeInfo(cdp);
      if (chk?.grid?.n && chk.feedback) {
        console.log(C.yellow(`  ↻ ${chk.feedback}`) + C.reset);
      } else if (chk?.grid?.n) {
        console.log(C.yellow('  ↻ tantangan berikutnya') + C.reset);
      }
    }
  }

  return { error: 'timeout', mode };
}

/** Klik tile grid berdasarkan nomor (1-based, baris-mayor) di dalam bframe. */
async function clickTiles(cdp, frameId, nums) {
  if (!nums.length) return;
  const docId = await frameDocId(cdp, frameId);
  if (!docId) return;
  const cells = await cdp.send('DOM.querySelectorAll', { nodeId: docId, selector: 'table td' }).catch(() => null);
  if (!cells?.nodeIds?.length) return;
  const off = await frameOffset(cdp, frameId);
  for (const n of nums) {
    const nodeId = cells.nodeIds[n - 1];
    if (!nodeId) continue;
    const box = await cdp.send('DOM.getBoxModel', { nodeId }).catch(() => null);
    if (!box) continue;
    const q = box.model.content;
    await clickAt(cdp, (q[0] + q[4]) / 2 + off.x, (q[1] + q[5]) / 2 + off.y);
    await waitMs(250);
  }
}

/**
 * Klik tombol reload (ikon daur ulang) di bframe untuk meminta gambar
 * tantangan baru ketika tidak ada kotak yang cocok dengan pertanyaan.
 */
async function clickReload(cdp, frameId) {
  const docId = await frameDocId(cdp, frameId);
  if (!docId) return false;
  for (const sel of ['#recaptcha-reload-button', '.rc-button-reload']) {
    const btn = await cdp.send('DOM.querySelector', { nodeId: docId, selector: sel }).catch(() => null);
    if (!btn?.nodeId) continue;
    const box = await cdp.send('DOM.getBoxModel', { nodeId: btn.nodeId }).catch(() => null);
    if (!box) continue;
    const off = await frameOffset(cdp, frameId);
    const q = box.model.content;
    await clickAt(cdp, (q[0] + q[4]) / 2 + off.x, (q[1] + q[5]) / 2 + off.y);
    return true;
  }
  return false;
}

/** Klik tombol Verify di bframe. */
async function clickVerify(cdp, frameId) {
  const docId = await frameDocId(cdp, frameId);
  if (!docId) return;
  const btn = await cdp.send('DOM.querySelector', { nodeId: docId, selector: '#recaptcha-verify-button' }).catch(() => null);
  if (!btn?.nodeId) return;
  const box = await cdp.send('DOM.getBoxModel', { nodeId: btn.nodeId }).catch(() => null);
  if (!box) return;
  const off = await frameOffset(cdp, frameId);
  const q = box.model.content;
  await clickAt(cdp, (q[0] + q[4]) / 2 + off.x, (q[1] + q[5]) / 2 + off.y);
}

module.exports = {
  solveInBrowser, showImage, ask, saveShot,
  widgetHtml, haveDisplayRenderer, findFrame, frameDocId, gridTiles, clickAt, elementCenter,
  clickTiles, clickVerify, clickReload, shotWidget, shotGrid, challengeInfo, clickCheckbox, stripTags, mainPrompt,
  frameOffset,
};
