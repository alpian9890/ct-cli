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

/**
 * DOM.querySelector dengan beberapa percobaan.
 *
 * bframe sempat berganti dokumen tepat saat ronde baru dibuat, sehingga
 * nodeId sesaat menjadi tidak valid dan query mengembalikan null/error.
 */
async function queryRetry(cdp, docId, selector, { attempts = 4, delayMs = 120, all = false } = {}) {
  for (let i = 0; i < attempts; i++) {
    try {
      const r = all
        ? await cdp.send('DOM.querySelectorAll', { nodeId: docId, selector })
        : await cdp.send('DOM.querySelector', { nodeId: docId, selector });
      const ok = all ? (r && r.nodeIds && r.nodeIds.length) : (r && r.nodeId !== undefined && r.nodeId !== null);
      if (ok) return r;
    } catch { /* coba lagi */ }
    await waitMs(delayMs);
  }
  return all ? { nodeIds: [] } : { nodeId: null };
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
  const table = await queryRetry(cdp, docId, 'table');
  if (!table?.nodeId) return { frameId: bf.id, prompt, grid: null };

  const cells = await queryRetry(cdp, docId, 'table td', { all: true });
  const rowsQ = await queryRetry(cdp, docId, 'table tr', { all: true });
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

  // --- tombol aksi: "Skip" (Next) atau "Verify" -------------------------
  let buttonLabel = null;
  let buttonId = null;
  const btn = await queryRetry(cdp, docId, '#recaptcha-verify-button');
  if (btn && btn.nodeId !== undefined && btn.nodeId !== null) {
    buttonId = 'recaptcha-verify-button';
    const h = await cdp.send('DOM.getOuterHTML', { nodeId: btn.nodeId }).catch(() => null);
    buttonLabel = stripTags(h?.outerHTML || '').trim() || null;
  }

  // --- identitas ronde: payload tile pertama (berubah tiap ronde) --------
  let roundId = null;
  const firstImg = await queryRetry(cdp, docId, 'table td img');
  if (firstImg && firstImg.nodeId !== undefined && firstImg.nodeId !== null) {
    const h = await cdp.send('DOM.getOuterHTML', { nodeId: firstImg.nodeId }).catch(() => null);
    const m = /p=([^"&]+)/.exec(h?.outerHTML || '');
    if (m) roundId = m[1].slice(0, 24);
  }

  // --- tile yang sudah aktif/terpilih ------------------------------------
  let selectedTiles = 0;
  try {
    const sel = await cdp.send('DOM.querySelectorAll', {
      nodeId: docId, selector: 'table td.rc-imageselect-tileselected',
    });
    selectedTiles = (sel.nodeIds || []).length;
  } catch { /* opsional */ }

  return {
    frameId: bf.id,
    prompt,
    feedback,
    buttonId,
    buttonLabel,
    // "Skip" = ada gambar berikutnya (Next); "Verify" = ronde terakhir
    isFinal: !buttonLabel || /verify|verifikasi/i.test(buttonLabel),
    roundId,
    selectedTiles,
    grid: { n, rows, cols, box: gridBox },
  };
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
/**
 * bukaCaptcha() — buka widget captcha untuk satu tugas dan kembalikan sesi.
 *
 * Dipisah dari interaksi agar bisa dikendalikan UI web (tanpa prompt terminal).
 * Sesi menyediakan operasi: state(), tampilkan(), klik(nomor), reload(), skip().
 */
async function bukaCaptcha(pool, { pageUrl, siteKey, userAgent, mode = 'v2', widgetSize = null }) {
  const cdp = await pool.acquire({ userAgent });

  if (userAgent) {
    try { await cdp.send('Network.setUserAgentOverride', { userAgent }); } catch { /* opsional */ }
  }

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
    // frame screencast (widget live) -> handler terpisah
    if (method === 'Page.screencastFrame') {
      if (session._castHandler) session._castHandler(params);
      return;
    }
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

  // muat widget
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
    if (st.log === 'rendered' || st.token) break;
    await waitMs(300);
  }

  const session = {
    mode,
    cdp,
    pool,
    origin,
    /** Status terkini: token, waktu, tantangan, prompt, kotak. */
    async status() {
      const s = await state();
      if (s.token) return { state: 'token', token: s.token, log: s.log };
      if (s.log === 'captcha-load-error') return { state: 'error', error: 'captcha-load-error' };
      if (s.log === 'frame-load-error') return { state: 'error', error: 'frame-load-error' };

      const info = await challengeInfo(cdp);
      if (info?.grid?.n) {
        return {
          state: 'challenge',
          prompt: mainPrompt(info.prompt) || info.prompt || '',
          rawPrompt: info.prompt || '',
          feedback: info.feedback || '',
          grid: { n: info.grid.n, rows: info.grid.rows, cols: info.grid.cols },
          buttonLabel: info.buttonLabel || null,
          isFinal: !!info.isFinal,
          roundId: info.roundId || null,
          selectedTiles: info.selectedTiles || 0,
          startedAt: session.t0,
        };
      }
      return { state: 'widget', log: s.log, startedAt: session.t0 };
    },

    /** Gambar grid (JPEG base64) untuk ditampilkan di UI. */
    async gridImage({ format = 'jpeg' } = {}) {
      const info = await challengeInfo(cdp);
      if (!info?.grid?.n) return null;
      const clip = info.grid.box
        ? { x: Math.max(0, info.grid.box.x - 4), y: Math.max(0, info.grid.box.y - 4),
            width: info.grid.box.w + 8, height: info.grid.box.h + 8, scale: 1 }
        : undefined;
      const shot = format === 'png'
        ? await cdp.send('Page.captureScreenshot', { format: 'png', clip })
        : await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 88, clip });
      return { image: shot.data, grid: { n: info.grid.n, rows: info.grid.rows, cols: info.grid.cols } };
    },

    /** Gambar seluruh area widget (untuk v2 sebelum tantangan). */
    async widgetImage({ format = 'jpeg' } = {}) {
      const anchor = await findFrame(cdp, '/recaptcha/api2/anchor').catch(() => null);
      const off = await frameOffset(cdp, anchor?.id || null, 'anchor');
      if (!off || off.w <= 0) return null;
      const clip = { x: Math.max(0, off.x - 6), y: Math.max(0, off.y - 6),
        width: off.w + 12, height: off.h + 12, scale: 1 };
      const shot = format === 'png'
        ? await cdp.send('Page.captureScreenshot', { format: 'png', clip })
        : await cdp.send('Page.captureScreenshot', { format: 'jpeg', quality: 90, clip });
      return { image: shot.data, box: off };
    },

    /** Klik kotak bernomor lalu Verify. */
    async answer(nums) {
      const info = await challengeInfo(cdp);
      if (!info?.grid?.n) return { ok: false, error: 'tidak ada tantangan' };
      const max = info.grid.n;
      if (nums.some((n) => !Number.isInteger(n) || n < 1 || n > max)) {
        return { ok: false, error: `nomor harus 1..${max}` };
      }

      // klik kotak yang dipilih
      await clickTiles(cdp, info.frameId, nums);
      await waitMs(400);

      // klik tombol: labelnya "Skip" (lanjut gambar berikutnya) atau "Verify"
      await clickVerify(cdp, info.frameId);
      await waitMs(1200);

      return {
        ok: true,
        clicked: nums,
        isFinal: !!info.isFinal,
        buttonLabel: info.buttonLabel,
        roundId: info.roundId,
      };
    },

    /** Klik ulang checkbox (bila auto-click gagal). */
    async reclick() {
      const okc = await clickCheckbox(cdp, { timeoutMs: 5000 });
      await waitMs(1500);
      return { ok: okc };
    },

    /** Minta gambar tantangan baru. */
    async reload() {
      const info = await challengeInfo(cdp);
      if (!info?.frameId) return { ok: false };
      const okr = await clickReload(cdp, info.frameId);
      await waitMs(2000);
      return { ok: okr };
    },

    /** Ambil token (bila widget sudah selesai). */
    async token() {
      const s = await state();
      if (s.token) { pool.noteToken(); return s.token; }
      return null;
    },

    /** Auto-click checkbox seperti aplikasi (dipanggil sekali). */
    async autoClick() {
      return clickCheckbox(cdp);
    },

    // --- kontrol tampilan langsung (widget asli, bukan screenshot) --------
    _casting: false,

    /** Mulai streaming frame widget asli ke UI (CDP screencast). */
    async startCast({ width = 420, height = 640, quality = 72, onFrame } = {}) {
      try {
        await cdp.send('Emulation.setDeviceMetricsOverride', {
          width, height, deviceScaleFactor: 2, mobile: true,
        });
      } catch { /* opsional */ }

      // simpan handler frame terpisah; cdp.onEvent yang sudah ada tetap dipakai
      session._castHandler = (p) => {
        // ACK wajib; tanpa ini Chrome hanya mengirim satu frame.
        // Ack dikirim tanpa ditunggu agar tidak memperlambat aliran frame.
        cdp.send('Page.screencastFrameAck', { sessionId: p.sessionId }).catch(() => {});
        if (onFrame) onFrame(p.data, p.metadata || {});
      };
      await cdp.send('Page.startScreencast', {
        format: 'jpeg', quality, maxWidth: width, maxHeight: height, everyNthFrame: 1,
      });
      session._casting = true;
    },

    /** Hentikan streaming. */
    async stopCast() {
      if (!session._casting) return;
      try { await cdp.send('Page.stopScreencast'); } catch { /* opsional */ }
      session._castHandler = null;
      session._casting = false;
    },

    // --- relay input: klik dilakukan di halaman captcha ASLI --------------
    /** Klik pada koordinat CSS di viewport widget. */
    async tap(x, y) {
      await clickAt(cdp, x, y);
      return { ok: true };
    },

    /** Ketik teks (mis. jawaban audio) ke elemen yang fokus. */
    async typeText(text) {
      for (const ch of String(text)) {
        await cdp.send('Input.dispatchKeyEvent', { type: 'char', text: ch });
      }
      return { ok: true };
    },

    /** Tekan tombol khusus: Enter / Tab / Backspace. */
    async key(name) {
      const map = {
        Enter: { key: 'Enter', code: 'Enter', windowsVirtualKeyCode: 13 },
        Tab: { key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9 },
        Backspace: { key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 },
      };
      const k = map[name];
      if (!k) return { ok: false };
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyDown', ...k });
      await cdp.send('Input.dispatchKeyEvent', { type: 'keyUp', ...k });
      return { ok: true };
    },

    /** Tutup halaman, biarkan browser tetap hidup untuk tugas berikutnya. */
    async close() {
      try {
        await cdp.send('Fetch.disable');
        await cdp.send('Page.navigate', { url: 'about:blank' });
      } catch { /* opsional */ }
    },
  };

  session.t0 = Date.now();
  return session;
}

/**
 * solveInBrowser — alur terminal (dipakai `ctsolver task`).
 * Memakai sesi di atas lalu meminta input lewat terminal.
 */
async function solveInBrowser(pool, { pageUrl, siteKey, userAgent, mode = 'v2', widgetSize = null, timeoutMs = 120000 }) {
  const sess = await bukaCaptcha(pool, { pageUrl, siteKey, userAgent, mode, widgetSize });
  const cdp = sess.cdp;

  try {
    // token langsung (v3 / invisible)
    let t = await sess.token();
    if (t) return { token: t, mode: sess.mode };

    if (sess.mode === 'v3') {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        t = await sess.token();
        if (t) return { token: t, mode: sess.mode };
        const stt = await sess.status();
        if (stt.state === 'error') return { error: stt.error, mode: sess.mode };
        const info = await challengeInfo(cdp);
        if (info?.grid?.n) break;
        await waitMs(400);
      }
      if (!t) {
        const stt = await sess.status();
        if (stt.state !== 'challenge') return { error: 'timeout', mode: sess.mode };
      }
    }

    if (sess.mode === 'v2') {
      console.log('\n  ' + C.dim('reCAPTCHA v2 — checkbox diklik otomatis...'));
      await sess.autoClick();
      for (let i = 0; i < 30; i++) {
        t = await sess.token();
        if (t) return { token: t, mode: sess.mode };
        const stt = await sess.status();
        if (stt.state === 'challenge') break;
        if (stt.state === 'error') return { error: stt.error, mode: sess.mode };
        await waitMs(400);
      }
    }

    const deadline = Date.now() + timeoutMs;
    let round = 0;

    while (Date.now() < deadline) {
      t = await sess.token();
      if (t) return { token: t, mode: sess.mode };

      const stt = await sess.status();
      if (stt.state === 'error') return { error: stt.error, mode: sess.mode };

      if (stt.state !== 'challenge') {
        const wf = await sess.widgetImage({ format: 'png' });
        console.log('  ' + C.yellow('Belum ada tantangan gambar. Widget saat ini:'));
        if (wf) showImage(saveShot(wf.image, 'widget'));
        const r0 = await ask("  [Enter] cek lagi · 0 = klik checkbox · s = skip > ");
        if (r0 && r0.type === 'hint') {
          if (r0.value === 'stop') return { stopped: true, mode: sess.mode };
          if (r0.value === 'skip') return { skipped: true, mode: sess.mode };
          if (r0.value === 'reload') { await sess.reload(); continue; }
        }
        if (r0 && r0.type === 'cancel') return { skipped: true, mode: sess.mode };
        const a0 = asText(r0).trim();
        if (a0.toLowerCase() === 's') return { skipped: true, mode: sess.mode };
        if (a0 === '0') await sess.reclick();
        continue;
      }

      round += 1;
      const gi = await sess.gridImage({ format: 'png' });

      console.log('\n' + C.bold('='.repeat(64)) + C.reset);
      console.log(C.cyan(' PERTANYAAN: ') + C.bold(stt.prompt || '(lihat gambar)') + C.reset);
      console.log(C.dim(` Grid ${stt.grid.rows}x${stt.grid.cols} = ${stt.grid.n} kotak · ronde ${round}`) + C.reset);
      if (stt.feedback) console.log(C.red(` Server: ${stt.feedback}`) + C.reset);
      console.log(C.bold('='.repeat(64)) + C.reset);

      if (gi) showImage(saveShot(gi.image, 'challenge'), stt.grid.rows, stt.grid.cols);

      console.log(`  ketik nomor kotak (1..${stt.grid.n}), pisah spasi. contoh: 1 3 5`);
      console.log(`  0 = klik ulang checkbox · r = gambar baru · s = lewati tugas ini`);

      const rIn = await ask('> ');

      if (rIn && rIn.type === 'hint') {
        if (rIn.value === 'stop') return { stopped: true, mode: sess.mode };
        if (rIn.value === 'skip') { console.log(C.dim('  /skip diterima')); return { skipped: true, mode: sess.mode }; }
        if (rIn.value === 'reload') { await sess.reload(); round -= 1; continue; }
      }
      if (rIn && rIn.type === 'cancel') return { skipped: true, mode: sess.mode };

      const ans = asText(rIn).trim();
      if (ans.toLowerCase() === 's') return { skipped: true, mode: sess.mode };
      if (ans === '0') { await sess.reclick(); round -= 1; continue; }
      if (ans.toLowerCase() === 'r') { await sess.reload(); round -= 1; continue; }

      let nums = [];
      if (ans !== '') {
        nums = ans.split(/[\s,]+/).filter(Boolean).map(Number);
        if (nums.some((x) => !Number.isInteger(x) || x < 1 || x > stt.grid.n)) {
          console.log(C.red(`  input tidak valid (1..${stt.grid.n}). ulangi.`) + C.reset);
          round -= 1;
          continue;
        }
      }

      await sess.answer(nums);

      // beri waktu server memproses jawaban
      const rstart = Date.now();
      while (Date.now() - rstart < 12000) {
        t = await sess.token();
        if (t) return { token: t, mode: sess.mode };
        const chk = await challengeInfo(cdp);
        if (!chk?.grid?.n) break;
        if (chk.feedback) break;
        await waitMs(500);
      }
    }

    return { error: 'timeout', mode: sess.mode };
  } finally {
    await sess.close();
  }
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

/**
 * Ambil URL tile asli dari ronde aktif (gambar dari Google, bukan screenshot).
 * @param {object} cdp
 * @returns {Promise<{urls:string[], rows:number, cols:number, n:number}|null>}
 */
async function tileUrls(cdp) {
  const bf = await findFrame(cdp, '/recaptcha/api2/bframe');
  if (!bf) return null;
  const docId = await frameDocId(cdp, bf.id);
  if (!docId) return null;

  const imgs = await queryRetry(cdp, docId, 'table td img', { all: true });
  const ids = imgs.nodeIds || [];
  if (!ids.length) return null;

  const urls = [];
  for (const id of ids) {
    const h = await cdp.send('DOM.getOuterHTML', { nodeId: id }).catch(() => null);
    const m = /src="([^"]+)"/.exec(h?.outerHTML || '');
    if (m) urls.push(m[1].replace(/&amp;/g, '&'));
  }

  const rowsQ = await queryRetry(cdp, docId, 'table tr', { all: true });
  const rows = (rowsQ.nodeIds || []).length || 3;
  const cols = urls.length && rows ? Math.round(urls.length / rows) : 3;

  return { urls, rows, cols, n: urls.length };
}

/**
 * Unduh tile sebagai data URI agar bisa ditampilkan langsung di UI.
 * Google mengizinkan pengambilan tanpa cookie untuk URL payload ini.
 */
async function tileImages(cdp) {
  const info = await tileUrls(cdp);
  if (!info) return null;

  const tiles = [];
  for (const url of info.urls) {
    try {
      const r = await fetch(url, { headers: { 'User-Agent': 'Mozilla/5.0' } });
      if (!r.ok) { tiles.push(null); continue; }
      const type = r.headers.get('content-type') || 'image/jpeg';
      const buf = Buffer.from(await r.arrayBuffer());
      // batasi ukuran agar respons tidak membengkak
      if (buf.length > 300 * 1024) { tiles.push(null); continue; }
      tiles.push(`data:${type};base64,${buf.toString('base64')}`);
    } catch {
      tiles.push(null);
    }
  }
  return { tiles, rows: info.rows, cols: info.cols, n: info.n };
}

module.exports = {
  solveInBrowser, bukaCaptcha, tileUrls, tileImages, showImage, ask, saveShot,
  widgetHtml, haveDisplayRenderer, findFrame, frameDocId, gridTiles, clickAt, elementCenter,
  clickTiles, clickVerify, clickReload, shotWidget, shotGrid, challengeInfo, clickCheckbox, stripTags, mainPrompt,
  frameOffset,
};
