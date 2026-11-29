'use strict';
/**
 * background.js — service worker MV3 untuk ctsolver.
 *
 * Tanggung jawab:
 *   1. Menyimpan token & base URL backend (dari dashboard lewat bridge).
 *   2. Mengelola aturan declarativeNetRequest per tugas (hapus XFO/CSP,
 *      blokir subresource situs asli tanpa menyentuh chrome-extension://).
 *   3. Menyimpan tugas aktif dan meneruskannya ke content script.
 *   4. Membuka Opsi B (popup desktop / tab Android / tab latar untuk v3)
 *      dan menutupnya otomatis.
 *   5. Mengirim ready/token/error/action ke backend /api/ext/*.
 */

const RULE_HEADERS = 101;
// Catatan: rule 102 memakai urlFilter 'http*', sehingga hanya menyentuh
// http(s) dan tidak pernah memblokir widget_main.js / widget.css milik kita.
const RULE_BLOCK_SUBRESOURCES = 102;

/** @type {{token:string, baseUrl:string}|null} */
let auth = null;
/** @type {object|null} */
let activeTask = null;
let dashboardTabId = null;
let openedWindowId = null;
let openedTabId = null;
let openedForTaskId = null;   // tugas pemilik tab/jendela yang sedang terbuka
let openedMode = null;        // 'popup' | 'tab' | 'v3' | 'incognito'
let lastSeq = 0;              // urutan tugas; abaikan update yang lebih lama

// Antrean: semua transisi tugas dijalankan berurutan agar tidak ada balapan
// antara "tutup tab tugas lama" dan "buka tab tugas baru".
let queue = Promise.resolve();
function serialize(fn) {
  const next = queue.then(fn, fn);
  queue = next.catch(() => {});
  return next;
}
let fallbackPoll = null;

// ---------------------------------------------------------------- storage
async function loadState() {
  try {
    const s = await chrome.storage.session.get(['auth', 'activeTask', 'dashboardTabId']);
    if (s.auth) auth = s.auth;
    if (s.activeTask) activeTask = s.activeTask;
    if (s.dashboardTabId) dashboardTabId = s.dashboardTabId;
  } catch { /* storage.session bisa tidak tersedia */ }
}

async function saveState() {
  try {
    await chrome.storage.session.set({ auth, activeTask, dashboardTabId });
  } catch { /* abaikan */ }
}

loadState();

// ---------------------------------------------------------------- backend
async function api(path, body) {
  if (!auth || !auth.token || !auth.baseUrl) throw new Error('belum terhubung ke ctsolver');
  const res = await fetch(`${auth.baseUrl}${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'Content-Type': 'application/json', 'x-ct-token': auth.token },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* abaikan */ }
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  return data;
}

// ------------------------------------------------------- DNR (header) ----
async function installRules(task) {
  if (!task || !task.bareHost) return;
  const domains = [task.bareHost, `www.${task.bareHost}`];
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [RULE_HEADERS, RULE_BLOCK_SUBRESOURCES],
      addRules: [
        {
          id: RULE_HEADERS,
          priority: 2,
          action: {
            type: 'modifyHeaders',
            responseHeaders: [
              { header: 'x-frame-options', operation: 'remove' },
              { header: 'content-security-policy', operation: 'remove' },
              { header: 'content-security-policy-report-only', operation: 'remove' },
              { header: 'cross-origin-embedder-policy', operation: 'remove' },
              { header: 'cross-origin-opener-policy', operation: 'remove' },
            ],
          },
          condition: { requestDomains: domains, resourceTypes: ['main_frame', 'sub_frame'] },
        },
        {
          // Blokir seluruh aset http(s) milik situs target: HTML awal cukup
          // untuk menetapkan origin, sisanya akan diganti content script.
          id: RULE_BLOCK_SUBRESOURCES,
          priority: 1,
          action: { type: 'block' },
          condition: {
            urlFilter: 'http*',
            initiatorDomains: domains,
            excludedRequestDomains: [
              'google.com', 'www.google.com',
              'gstatic.com', 'www.gstatic.com',
              'recaptcha.net', 'www.recaptcha.net',
              'hcaptcha.com', 'js.hcaptcha.com', 'newassets.hcaptcha.com',
              'imgs.hcaptcha.com', 'assets.hcaptcha.com',
              '127.0.0.1', 'localhost',
            ],
            resourceTypes: ['script', 'stylesheet', 'image', 'font', 'media',
              'xmlhttprequest', 'ping', 'websocket', 'other'],
          },
        },
      ],
    });
  } catch (e) {
    console.warn('[ctsolver] gagal memasang DNR:', e && e.message);
  }
}

async function clearRules() {
  try {
    await chrome.declarativeNetRequest.updateSessionRules({
      removeRuleIds: [RULE_HEADERS, RULE_BLOCK_SUBRESOURCES],
    });
  } catch { /* abaikan */ }
}

// ------------------------------------------------------------ Opsi B ------
function isAndroid() {
  return /Android/i.test(navigator.userAgent || '');
}

async function incognitoAllowed() {
  try {
    return await new Promise((resolve) => {
      try { chrome.extension.isAllowedIncognitoAccess((ok) => resolve(!!ok)); }
      catch { resolve(false); }
    });
  } catch { return false; }
}

async function openOptionB(task) {
  await closeOptionB({ onlyTaskId: null });   // tutup sisa tab tugas lain

  // Mode bersih: jendela incognito (profil/storage terpisah). Berguna saat
  // profil normal punya cookie/blocker yang membuat reCAPTCHA menolak.
  if (task.incognito) {
    if (!(await incognitoAllowed())) {
      throw new Error('izinkan ekstensi di Incognito: chrome://extensions → Details → Allow in Incognito');
    }
    const win = await chrome.windows.create({
      url: task.targetUrl, type: 'popup', width: 430, height: 660,
      focused: true, incognito: true,
    });
    openedWindowId = win.id;
    openedForTaskId = task.taskId;
    openedMode = 'incognito';
    return { mode: 'incognito' };
  }

  // v3: tab latar belakang, tanpa mengambil fokus pengguna.
  if (task.isV3) {
    const tab = await chrome.tabs.create({ url: task.targetUrl, active: false });
    openedTabId = tab.id;
    openedForTaskId = task.taskId;
    openedMode = 'v3';
    return { mode: 'tab' };
  }

  if (!isAndroid() && chrome.windows && chrome.windows.create) {
    try {
      const win = await chrome.windows.create({
        url: task.targetUrl, type: 'popup', width: 430, height: 660, focused: true,
      });
      openedWindowId = win.id;
      openedForTaskId = task.taskId;
      openedMode = 'popup';
      return { mode: 'popup' };
    } catch { /* lanjut ke tab */ }
  }
  const tab = await chrome.tabs.create({ url: task.targetUrl, active: true });
  openedTabId = tab.id;
  openedForTaskId = task.taskId;
  openedMode = 'tab';
  return { mode: 'tab' };
}

/**
 * Tutup jendela/tab Opsi B.
 * @param {{refocus?:boolean, onlyTaskId?:string|null}} o
 *   onlyTaskId: bila diisi, hanya ditutup kalau tab itu milik tugas tersebut.
 */
async function closeOptionB({ refocus = true, onlyTaskId = undefined } = {}) {
  const owned = openedForTaskId;
  if (onlyTaskId !== undefined && onlyTaskId !== null && owned !== onlyTaskId) return;

  const wasBackground = openedMode === 'v3';
  if (openedWindowId != null) {
    try { await chrome.windows.remove(openedWindowId); } catch { /* abaikan */ }
    openedWindowId = null;
  }
  if (openedTabId != null) {
    try { await chrome.tabs.remove(openedTabId); } catch { /* abaikan */ }
    openedTabId = null;
  }
  openedForTaskId = null;
  openedMode = null;

  // Tab latar (v3) tidak boleh merebut fokus pengguna.
  if (refocus && !wasBackground && dashboardTabId != null) {
    try { await chrome.tabs.update(dashboardTabId, { active: true }); } catch { /* abaikan */ }
  }
}

// ------------------------------------------------------------- tugas ------
function sameTask(a, b) {
  return !!a && !!b && a.taskId === b.taskId
    && a.modePreference === b.modePreference
    && a.targetUrl === b.targetUrl;
}

function stopFallbackPoll() {
  if (fallbackPoll) { clearInterval(fallbackPoll); fallbackPoll = null; }
}

/**
 * Saat tab dashboard berada di latar (Android), timer di halaman bisa
 * di-throttle. Service worker tetap memantau agar tahu tugas sudah berakhir.
 */
function startFallbackPoll(taskId) {
  stopFallbackPoll();
  fallbackPoll = setInterval(async () => {
    try {
      const r = await api('/api/ext/task');
      const t = r && r.task;
      if (!t || t.taskId !== taskId) {
        stopFallbackPoll();
        await closeOptionB({ refocus: true });
        await clearRules();
        activeTask = null;
        await saveState();
      }
    } catch { /* abaikan */ }
  }, 1500);
}

async function applyTask(task) {
  // Tolak update kedaluwarsa (urutan pesan bisa terbalik saat tab throttled).
  if (task && typeof task.seq === 'number') {
    if (task.seq < lastSeq) return;
    lastSeq = task.seq;
  }
  if (!task) {
    stopFallbackPoll();
    await closeOptionB({ refocus: true });
    await clearRules();
    activeTask = null;
    await saveState();
    return;
  }
  if (sameTask(activeTask, task)) return;

  const prev = activeTask;
  activeTask = task;
  await saveState();
  await installRules(task);

  task.incognito = task.modePreference === 'incognito';
  // v3 default memakai tab latar, kecuali pengguna memilih iframe secara eksplisit.
  const wantsPopup = (task.modePreference && task.modePreference !== 'iframe')
    || (task.isV3 && !task.forceIframe);
  if (wantsPopup) {
    if (!prev || prev.taskId !== task.taskId || prev.modePreference !== task.modePreference) {
      try {
        await openOptionB(task);
      } catch (e) {
        await api('/api/ext/error', {
          taskId: task.taskId, code: 'open-failed', message: e && e.message,
        }).catch(() => {});
      }
    }
    startFallbackPoll(task.taskId);
  } else {
    stopFallbackPoll();
    if (prev && (prev.taskId !== task.taskId || prev.modePreference !== 'iframe')) {
      await closeOptionB({ refocus: true });
    }
  }
}

// ------------------------------------------------------------ pesan -------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  (async () => {
    try {
      if (!msg || typeof msg !== 'object') return sendResponse({ ok: false });

      if (msg.type === 'CT_EXT_INIT') {
        auth = { token: msg.token, baseUrl: msg.baseUrl };
        if (sender && sender.tab && sender.tab.id != null) dashboardTabId = sender.tab.id;
        await saveState();
        return sendResponse({ ok: true, connected: true });
      }

      if (msg.type === 'CT_EXT_TASK_UPDATE') {
        if (sender && sender.tab && sender.tab.id != null) dashboardTabId = sender.tab.id;
        await serialize(() => applyTask(msg.task || null));
        return sendResponse({ ok: true });
      }

      if (msg.type === 'CT_EXT_GET_TASK') {
        if (!activeTask) await loadState();
        return sendResponse({ ok: true, task: activeTask });
      }

      if (msg.type === 'CT_EXT_EVENT') {
        const ev = msg.event || {};
        const taskId = ev.taskId || (activeTask && activeTask.taskId);

        if (ev.kind === 'ready') {
          if (activeTask && taskId === activeTask.taskId) {
            activeTask.ready = true;
            await saveState();
          }
          await api('/api/ext/ready', { taskId, mode: ev.mode || 'iframe' });
        } else if (ev.kind === 'token') {
          // Penting: tutup tab tugas ini DULU, baru laporkan token.
          // POST /api/ext/token memicu tugas berikutnya di backend; kalau tab
          // lama masih terbuka saat itu, tab-tab v3 akan menumpuk.
          await serialize(async () => {
            stopFallbackPoll();
            await closeOptionB({ refocus: true, onlyTaskId: taskId });
            await clearRules();
          });

          let lastErr = null;
          for (let i = 0; i < 3; i++) {
            try { await api('/api/ext/token', { taskId, token: ev.token }); lastErr = null; break; }
            catch (e) { lastErr = e; await new Promise((r) => setTimeout(r, 400)); }
          }
          if (lastErr) {
            await api('/api/ext/error', {
              taskId, code: 'token-post-failed', message: lastErr.message,
            }).catch(() => {});
          }
        } else if (ev.kind === 'error') {
          await api('/api/ext/error', {
            taskId, code: ev.code || 'error', message: ev.message || '',
          }).catch(() => {});
        } else if (ev.kind === 'action') {
          if (ev.action === 'skip') {
            await serialize(async () => {
              stopFallbackPoll();
              await closeOptionB({ refocus: true, onlyTaskId: taskId });
              await clearRules();
            });
          }
          await api('/api/ext/action', { taskId, type: ev.action });
        }
        return sendResponse({ ok: true });
      }

      if (msg.type === 'CT_EXT_REQUEST_IFRAME') {
        if (activeTask) {
          const t = activeTask;
          await serialize(async () => {
            t.modePreference = 'iframe';
            t.incognito = false;
            await saveState();
            await closeOptionB({ onlyTaskId: null, refocus: true });
            await clearRules();
          });
        }
        return sendResponse({ ok: true });
      }

      if (msg.type === 'CT_EXT_REQUEST_FALLBACK') {
        if (activeTask) {
          const t = activeTask;
          await serialize(async () => {
            t.modePreference = msg.incognito ? 'incognito' : 'popup';
            t.incognito = !!msg.incognito;
            await saveState();
            await closeOptionB({ onlyTaskId: null });
            await openOptionB(t);
          });
          await api('/api/ext/action', { taskId: t.taskId, type: 'fallback' }).catch(() => {});
        }
        return sendResponse({ ok: true });
      }

      return sendResponse({ ok: false, error: 'pesan tidak dikenal' });
    } catch (e) {
      return sendResponse({ ok: false, error: e && e.message });
    }
  })();
  return true;
});

// ------------------------------------------- penutupan manual Opsi B ------
chrome.tabs.onRemoved.addListener(async (tabId) => {
  if (tabId !== openedTabId) return;
  openedTabId = null;
  if (dashboardTabId != null) {
    try { await chrome.tabs.update(dashboardTabId, { active: true }); } catch { /* abaikan */ }
  }
  // Jangan auto-skip: pengguna masih bisa membuka lagi lewat tombol Popup.
});

/**
 * Bila tab tugas berpindah ke URL lain (redirect situs asli), tutup tab agar
 * tugas tidak menggantung di halaman tanpa captcha.
 */
chrome.tabs.onUpdated.addListener((tabId, info, tab) => {
  if (tabId !== openedTabId) return;
  const url = info.url || (tab && tab.url) || '';
  if (!url || url === 'about:blank') return;
  if (url.includes('__ct_ext=1')) return;

  const owner = openedForTaskId;
  serialize(async () => {
    await closeOptionB({ refocus: true, onlyTaskId: owner });
    await clearRules();
  });
  if (owner) {
    api('/api/ext/error', {
      taskId: owner, code: 'tab-redirected', message: url.slice(0, 200),
    }).catch(() => {});
  }
});

chrome.windows.onRemoved.addListener(async (windowId) => {
  if (windowId !== openedWindowId) return;
  openedWindowId = null;
});

// --------------------------------------------------- error navigasi -------
chrome.webNavigation.onErrorOccurred.addListener((d) => {
  if (!activeTask || !activeTask.taskId) return;
  if (d.frameId !== 0) return;
  if (!d.url) return;
  // Hanya navigasi untuk tugas ini.
  let taskParam = '';
  try { taskParam = new URL(d.url).searchParams.get('task') || ''; } catch { return; }
  if (taskParam !== activeTask.taskId) return;
  // window.stop() / pembatalan navigasi normal: bukan kegagalan.
  if (d.error === 'net::ERR_ABORTED') return;
  // Sudah siap: jangan laporkan error susulan.
  if (activeTask.ready) return;

  api('/api/ext/error', {
    taskId: activeTask.taskId,
    code: 'navigation-error',
    message: d.error || 'gagal memuat halaman target',
  }).catch(() => {});
});

chrome.runtime.onSuspend && chrome.runtime.onSuspend.addListener(() => { clearRules(); });
