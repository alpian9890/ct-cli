'use strict';
/**
 * background.js — service worker MV3 untuk ctsolver.
 *
 * Tanggung jawab:
 *   1. Menyimpan token & base URL backend (dari dashboard lewat bridge).
 *   2. Mengelola aturan declarativeNetRequest per tugas (hapus XFO/CSP,
 *      blokir subresource situs asli).
 *   3. Menyimpan tugas aktif dan meneruskannya ke content script.
 *   4. Membuka Opsi B (popup desktop / tab Android) dan menutupnya otomatis.
 *   5. Mengirim ready/token/error/action ke backend /api/ext/*.
 */

const RULE_HEADERS = 101;
// Catatan: tidak ada rule "block" untuk subresource situs asli.
// window.stop() di content script sudah menghentikan parsing, dan rule block
// berisiko ikut memblokir widget_main.js (chrome-extension://) milik kita.

/** @type {{token:string, baseUrl:string}|null} */
let auth = null;
/** @type {object|null} */
let activeTask = null;
let dashboardTabId = null;
let openedWindowId = null;
let openedTabId = null;

// ---------------------------------------------------------------- storage
// Service worker MV3 bisa tidur; simpan state penting agar tidak hilang.
async function loadState() {
  try {
    const s = await chrome.storage.session.get(['auth', 'activeTask', 'dashboardTabId']);
    if (s.auth) auth = s.auth;
    if (s.activeTask) activeTask = s.activeTask;
    if (s.dashboardTabId) dashboardTabId = s.dashboardTabId;
  } catch { /* storage.session bisa tidak tersedia di versi lama */ }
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
    headers: {
      'Content-Type': 'application/json',
      'x-ct-token': auth.token,
    },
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
      removeRuleIds: [RULE_HEADERS],
      addRules: [
        {
          id: RULE_HEADERS,
          priority: 1,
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
          condition: {
            requestDomains: domains,
            resourceTypes: ['main_frame', 'sub_frame'],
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
      removeRuleIds: [RULE_HEADERS],
    });
  } catch { /* abaikan */ }
}

// ------------------------------------------------------------ Opsi B ------
async function openOptionB(task) {
  await closeOptionB();
  const isAndroid = /Android/i.test(navigator.userAgent || '');
  if (!isAndroid && chrome.windows && chrome.windows.create) {
    try {
      const win = await chrome.windows.create({
        url: task.targetUrl,
        type: 'popup',
        width: 430,
        height: 640,
        focused: true,
      });
      openedWindowId = win.id;
      return { mode: 'popup' };
    } catch { /* lanjut ke tab */ }
  }
  const tab = await chrome.tabs.create({ url: task.targetUrl, active: true });
  openedTabId = tab.id;
  return { mode: 'tab' };
}

async function closeOptionB() {
  if (openedWindowId != null) {
    try { await chrome.windows.remove(openedWindowId); } catch { /* abaikan */ }
    openedWindowId = null;
  }
  if (openedTabId != null) {
    try { await chrome.tabs.remove(openedTabId); } catch { /* abaikan */ }
    openedTabId = null;
    if (dashboardTabId != null) {
      try { await chrome.tabs.update(dashboardTabId, { active: true }); } catch { /* abaikan */ }
    }
  }
}

// ------------------------------------------------------------- tugas ------
function sameTask(a, b) {
  return !!a && !!b && a.taskId === b.taskId && a.modePreference === b.modePreference
    && a.targetUrl === b.targetUrl;
}

async function applyTask(task) {
  if (!task) {
    await closeOptionB();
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

  // Opsi B dipilih (fallback/manual) -> buka popup/tab.
  if (task.modePreference && task.modePreference !== 'iframe') {
    await openOptionB(task);
  } else if (prev && prev.taskId === task.taskId && prev.modePreference !== 'iframe') {
    // kembali ke iframe
    await closeOptionB();
  }
  if (prev && prev.taskId !== task.taskId) await closeOptionB();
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
        await applyTask(msg.task || null);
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
          await api('/api/ext/ready', { taskId, mode: ev.mode || 'iframe' });
        } else if (ev.kind === 'token') {
          await api('/api/ext/token', { taskId, token: ev.token });
          await closeOptionB();
          await clearRules();
        } else if (ev.kind === 'error') {
          await api('/api/ext/error', { taskId, code: ev.code || 'error', message: ev.message || '' });
        } else if (ev.kind === 'action') {
          await api('/api/ext/action', { taskId, type: ev.action });
          if (ev.action === 'skip') { await closeOptionB(); await clearRules(); }
        }
        return sendResponse({ ok: true });
      }

      if (msg.type === 'CT_EXT_REQUEST_FALLBACK') {
        if (activeTask) {
          activeTask.modePreference = 'popup';
          await saveState();
          await openOptionB(activeTask);
          await api('/api/ext/action', { taskId: activeTask.taskId, type: 'fallback' }).catch(() => {});
        }
        return sendResponse({ ok: true });
      }

      return sendResponse({ ok: false, error: 'pesan tidak dikenal' });
    } catch (e) {
      return sendResponse({ ok: false, error: e && e.message });
    }
  })();
  return true; // respons asinkron
});

// --------------------------------------------------- error navigasi -------
chrome.webNavigation.onErrorOccurred.addListener((d) => {
  if (!activeTask) return;
  if (d.frameId !== 0) return;
  if (!d.url || !d.url.includes('__ct_ext=1')) return;
  api('/api/ext/error', {
    taskId: activeTask.taskId,
    code: 'navigation-error',
    message: d.error || 'gagal memuat halaman target',
  }).catch(() => {});
});

// Bersihkan aturan bila service worker dimatikan paksa.
chrome.runtime.onSuspend && chrome.runtime.onSuspend.addListener(() => { clearRules(); });
