'use strict';
/**
 * worker.js — semua panggilan API worker, identik dengan APK v1.4.6
 *
 * Sumber endpoint & payload: assets/index.android.bundle modul 610.
 *
 * Setiap request menyertakan tanda tangan asli aplikasi:
 *   mn  = packForClient()
 *   ray = md5(uid + '-' + app-token + '-' + mn + '-' + salt)
 * sehingga server mengenali request sebagai berasal dari worker app.
 */

const {
  APP_TOKEN, APP_VERSION, BCS_HOST, CT_HOST,
  packForClient, rayFor, crownFor, httpJson,
} = require('./appclient');

/**
 * Base payload worker-app.
 *
 * PENTING: tiap endpoint memakai identitas berbeda untuk `ray`.
 * Diverifikasi dari modul 610 bundle:
 *   uid      -> settingsSession, newCaptcha, captchaResponse,
 *               captchaSkipped, captchaInvalid
 *   username -> updateUserScreen, userStatistics, updateUserStatus,
 *               testCaptchaV3, verifyV3Response
 * `userAgentNew` tidak memakai ray sama sekali.
 */
function basePayload(session, extra = {}, identity = 'uid') {
  const mn = packForClient();
  const subject = identity === 'username' ? session.username : session.uid;
  return {
    uid: session.uid,
    app_version: APP_VERSION,
    droid_version: true,
    'app-token': APP_TOKEN,
    mn,
    ...extra,
    ray: rayFor(subject, mn),
  };
}

// --- retry untuk gangguan sesaat ------------------------------------------

/**
 * Server kadang membalas 404/5xx sesaat (load-balancer belum sinkron).
 * APK sendiri tidak punya retry untuk settings/session, tapi CLI perlu
 * tahan gangguan ini agar tidak gagal hanya karena 404 sesaat.
 */
async function withRetry(fn, { attempts = 3, delayMs = 1200, retryOn = [404, 429, 500, 502, 503, 504] } = {}) {
  let last;
  for (let i = 0; i < attempts; i++) {
    last = await fn();
    if (!retryOn.includes(last.status)) return last;
    if (i < attempts - 1) await new Promise((r) => setTimeout(r, delayMs));
  }
  return last;
}

// --- worker-app API --------------------------------------------------------

/** POST /worker-app/settings/session — dipanggil tepat setelah login. */
async function settingsSession(session) {
  const mn = packForClient();
  const body = {
    uid: session.uid,
    app_version: APP_VERSION,
    droid_version: true,
    'app-token': APP_TOKEN,
    mn,
  };
  return withRetry(() => httpJson('POST', `${BCS_HOST}/worker-app/settings/session`, body));
}

/** POST /worker-app/captcha/new — ambil satu captcha. */
async function newCaptcha(session, wid = 1, includeFuncaptcha = false) {
  const body = basePayload(session, {
    wid,
    token: session.ctToken,
  });
  if (includeFuncaptcha) body.include_funcaptcha = true;
  // captcha/new TIDAK di-retry: respons {} berarti "belum ada tugas";
  // pemanggil yang mengulang (seperti APK, tiap 3 detik).
  return httpJson('POST', `${BCS_HOST}/worker-app/captcha/new`, body);
}

/** POST /worker-app/captcha/response — kirim jawaban captcha. */
async function captchaResponse(session, captcha, response, { wid = 1, error } = {}) {
  const mn = packForClient();
  const ray = rayFor(session.uid, mn);
  const br = captcha.br ?? captcha.br_s ?? '';
  const crown = crownFor(session.username, mn, response, br);

  const body = {
    uid: session.uid,
    app_version: APP_VERSION,
    droid_version: true,
    'app-token': APP_TOKEN,
    mn,
    ray,
    crown,
    wid,
    br,
    token: session.ctToken,
    response,
    usedUA: captcha.userAgent,
  };
  if ((captcha.type === 'v3' || captcha.type === 'v3-enterprise')
      && captcha.v3_score !== undefined) {
    body.v3_score = captcha.v3_score;
  }
  if (captcha.cookie_output) body.cookie_output = captcha.cookie_output;
  if (error) body.error = error;
  if (captcha.hcaptchaRespKey) body.hcaptchaRespKey = captcha.hcaptchaRespKey;

  return withRetry(() => httpJson('POST', `${BCS_HOST}/worker-app/captcha/response`, body));
}

/** POST /worker-app/captcha/skip */
async function captchaSkipped(session, captcha) {
  const body = basePayload(session, {
    wid: 1,
    br: captcha?.br ?? '',
    token: session.ctToken,
  });
  return withRetry(() => httpJson('POST', `${BCS_HOST}/worker-app/captcha/skip`, body));
}

/** POST /worker-app/captcha/invalid */
async function captchaInvalid(session, captcha, error) {
  const body = basePayload(session, {
    wid: 1,
    br: captcha?.br ?? '',
    token: session.ctToken,
    error,
  });
  return withRetry(() => httpJson('POST', `${BCS_HOST}/worker-app/captcha/invalid`, body));
}

/** POST /worker-app/user/statistics */
async function userStatistics(session) {
  const mn = packForClient();
  const body = {
    uid: session.uid,
    app_version: APP_VERSION,
    chromeExtension: true,
    'app-token': APP_TOKEN,
    mn,
    ray: rayFor(session.username, mn),
    username: session.username,
  };
  return withRetry(() => httpJson('POST', `${BCS_HOST}/worker-app/user/statistics`, body));
}

/** POST /worker-app/user/status */
async function updateUserStatus(session, status, isEmulator) {
  const body = basePayload(session, {
    username: session.username,
    status,
  }, 'username');
  if (isEmulator !== undefined) body.isEmulator = isEmulator;
  return withRetry(() => httpJson('POST', `${BCS_HOST}/worker-app/user/status`, body));
}

/** POST /worker-app/user/screen */
async function updateUserScreen(session, screen) {
  const mn = packForClient();
  const body = {
    uid: session.uid,
    username: session.username,
    app_version: APP_VERSION,
    droid_version: true,
    'app-token': APP_TOKEN,
    mn,
    ray: rayFor(session.username, mn),
    screen,
  };
  return httpJson('POST', `${BCS_HOST}/worker-app/user/screen`, body);
}

/** POST /worker-app/user-agent/new */
async function userAgentNew(session, br) {
  const body = {
    username: session.username,
    app_version: APP_VERSION,
    droid_version: true,
    'app-token': APP_TOKEN,
    br,
  };
  return httpJson('POST', `${BCS_HOST}/worker-app/user-agent/new`, body);
}

/** POST /ct/priority */
async function updateWorkerPriority(session, priority) {
  return httpJson('POST', `${BCS_HOST}/ct/priority`, {
    action: 'SAVETEXT',
    uid: session.uid,
    priority,
  });
}

/** GET /worker-app/settings/react */
async function settings() {
  return httpJson('GET', `${BCS_HOST}/worker-app/settings/react?app-token=${APP_TOKEN}`);
}

// --- CAPTCHATypers (website) ----------------------------------------------

/** GET /Forms/GetEmployeeRate.ashx?Eid=<uid> */
async function todaysEarnings(session) {
  return httpJson('GET', `${CT_HOST}/Forms/GetEmployeeRate.ashx?Eid=${session.uid}`);
}

/** GET /Forms/GetMessages.ashx */
async function messages() {
  return httpJson('GET', `${CT_HOST}/Forms/GetMessages.ashx?`);
}

module.exports = {
  withRetry,
  basePayload,
  settingsSession, newCaptcha, captchaResponse, captchaSkipped, captchaInvalid,
  userStatistics, updateUserStatus, updateUserScreen, userAgentNew,
  updateWorkerPriority, settings, todaysEarnings, messages,
};
