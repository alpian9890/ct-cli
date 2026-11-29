# Rencana Implementasi Mode Chrome Extension (`ctsolver` Tanpa Proxy & Tanpa Chrome Headless)

Dokumen ini adalah panduan kerja bertahap (**checkpoint**) untuk menambahkan dukungan **Chrome Extension (Manifest V3)** pada `ctsolver` (`ct-cli`), sehingga seluruh proses verifikasi captcha di mode web (`ctsolver start --local`) berjalan **langsung di browser eksternal** (Chrome Desktop & Vivaldi Android):

- **Tanpa proxy (`8899`) / PAC** — tidak perlu ubah setelan proxy browser/Wi-Fi.
- **Tanpa Chrome headless** — menghemat ~400 MB RAM; tugas `v3` & `v3-enterprise` juga ditangani oleh ekstensi di browser eksternal.
- **Tanpa screenshot & tanpa screencast** — widget reCAPTCHA asli dirender langsung di browser pengguna.
- **Prioritas Opsi A (Iframe di Dashboard Worker)** dengan **Fallback Opsi B (Popup/Tab Terkelola Ekstensi)** apabila reCAPTCHA menolak/kesulitan berjalan di dalam iframe.

---

## Ringkasan Arsitektur Baru

```text
+-----------------------------------------------------------------------+
| Browser Eksternal (Chrome Desktop / Vivaldi Android)                  |
|                                                                       |
|  Tab Dashboard: http://localhost:8080/                                |
|  ├── webapp/public/app.js + index.html                                |
|  ├── bridge_localhost.js (Content Script ekstensi di localhost)       |
|  │                                                                    |
|  └── [Opsi A - Prioritas] <iframe src="https://target/?__ct_ext=1.."> |
|       └── content_isolated.js + widget_main.js (origin = target-host) |
|                                                                       |
|  [Opsi B - Fallback jika iframe gagal/diblokir Google]                |
|  ├── Desktop: chrome.windows.create({ type: 'popup', url })           |
|  └── Vivaldi Android: chrome.tabs.create({ url, active: true })       |
|       └── content_isolated.js + widget_main.js -> auto-close & balik  |
|                                                                       |
|  background.js (Service Worker MV3)                                   |
|  ├── Kelola declarativeNetRequest session rules (hapus CSP/XFO)       |
|  ├── Jalankan tugas v3/v3-enterprise di background tab/iframe         |
|  └── Kirim ready/token/skip/error ke http://127.0.0.1:8080/api/ext/*  |
+-----------------------------------------------------------------------+
                                   │
                                   ▼ HTTP JSON (x-ct-token)
+-----------------------------------------------------------------------+
| ctsolver (Node.js / binary SEA)                                       |
|  ├── lib/localmode.js   (tidak memanggil warmChrome() di mode ext)    |
|  ├── webapp/server.js   (endpoint /api/ext/* + UI statis)             |
|  └── webapp/session.js  (WebSession: _solveExt untuk v2 & v3)         |
+-----------------------------------------------------------------------+
```

### Struktur File yang Akan Dibuat & Dimodifikasi

**Folder baru `ct-cli/extension/`:**
```text
extension/
├── manifest.json          # Konfigurasi Manifest V3 (Desktop Chrome + Vivaldi Android)
├── background.js          # Service worker: aturan DNR, manajemen popup/tab, v3 runner, API sync
├── bridge_localhost.js    # Content script untuk localhost/127.0.0.1 (deteksi ext & sinkron token API)
├── content_isolated.js    # Content script (all_frames, document_start) penangkap halaman target
├── widget_main.js         # Renderer widget reCAPTCHA di MAIN world (web_accessible_resources)
└── widget.css             # Styling card widget minimal & responsif (mobile + desktop)
```

**File `ct-cli` yang dimodifikasi:**
- `lib/localmode.js` — flag/opsi mode ekstensi, lewati `warmChrome()` saat mode ekstensi aktif.
- `lib/settings.js` — (opsional) kunci pengaturan `solveMode` (`'ext'` / `'proxy'`).
- `webapp/server.js` — endpoint `/api/ext/*` untuk komunikasi aman antara ekstensi & `WebSession`.
- `webapp/session.js` — dukungan mode ekstensi di `_solve()` & `_solveExt()` (gantikan `_solveLive()` & `_solveHeadless()` saat ekstensi dipakai).
- `webapp/public/index.html`, `webapp/public/app.js`, `webapp/public/app.css` — kontainer `<iframe>` Opsi A, tombol fallback Opsi B, deteksi status ekstensi, sembunyikan panduan proxy bila ekstensi aktif.

---

## Phase 0 — Kontrak Protokol Backend ↔ Ekstensi

Sebelum menulis kode ekstensi maupun mengubah server, kunci kontrak data agar backend dan ekstensi sinkron.

### Checklist Phase 0
- [ ] **0.1. Tentukan mekanisme autentikasi API ekstensi:**
  - `webapp/server.js` saat ini membuat `token` acak per proses (`GET /token` same-origin).
  - Agar `background.js` bisa memanggil `POST /api/ext/*` dengan header `x-ct-token` tanpa user copy-paste token:
    1. Saat dashboard `http://localhost:8080/` (atau `http://127.0.0.1:8080/`) terbuka, `webapp/public/app.js` mengambil `TOKEN` dari `/token`.
    2. `app.js` mengirim `window.postMessage({ source: 'ctsolver-ui', type: 'CT_EXT_INIT', token: TOKEN, origin: location.origin }, location.origin)`.
    3. `bridge_localhost.js` meneruskan `{ token, baseUrl }` ke `background.js` melalui `chrome.runtime.sendMessage`, lalu `background.js` menyimpannya di `chrome.storage.session` (atau memori service worker + fallback storage).
- [ ] **0.2. Tetapkan format payload tugas (`extTask`) dari `WebSession.snapshot()` dan `/api/ext/task`:**
  ```json
  {
    "taskId": "a1b2c3d4e5f6",
    "br": "6b09...",
    "pageUrl": "http://contoh.com/login",
    "host": "contoh.com",
    "bareHost": "contoh.com",
    "targetUrl": "http://contoh.com/?__ct_ext=1&task=a1b2c3d4e5f6",
    "siteKey": "6Lcc...",
    "type": "v2",
    "size": "normal",
    "enterprise": false,
    "isV3": false,
    "action": "",
    "dark": true,
    "modePreference": "iframe",
    "state": "menunggu"
  }
  ```
  - **Catatan penting protokol URL:** Ambil `protocol` (`http:` atau `https:`) langsung dari `new URL(c.page_url)` untuk membentuk `targetUrl`. Tidak seperti proxy HTTP yang hanya mencegat `http://`, ekstensi mendukung `http://` maupun `https://`.
- [ ] **0.3. Tetapkan daftar endpoint baru di `webapp/server.js`:**
  - `GET  /api/ext/task` — mengembalikan `extTask` yang sedang aktif (atau `{ task: null }`).
  - `POST /api/ext/ready` — body `{ taskId, mode: 'iframe'|'popup'|'tab' }`, menandai widget sudah ter-render.
  - `POST /api/ext/token` — body `{ taskId, token }`, langsung menyerahkan token ke `WebSession` untuk di-submit ke server CT.
  - `POST /api/ext/action` — body `{ taskId, type: 'skip'|'fallback' }`, melewatkan tugas atau meminta perpindahan dari Opsi A ke Opsi B.
  - `POST /api/ext/error` — body `{ taskId, code, message }`, melaporkan error (mis. `captcha-load-error`, `iframe-blocked`, `network-error`).

---

## Phase 1 — Prototipe Ekstensi MV3 & Uji Kelayakan Opsi A (Iframe) vs Opsi B

> **Tujuan Phase 1:** Membuktikan lebih awal di browser target (**Chrome Desktop** dan **Vivaldi Android**) bahwa widget reCAPTCHA dari server CT benar-benar mau dirender dan menghasilkan token valid di dalam `<iframe src="http(s)://target-host/?__ct_ext=1...">` pada dashboard `localhost:8080`.

### Checklist Phase 1
- [ ] **1.1. Buat `extension/manifest.json` (Manifest V3):**
  - Gunakan `"manifest_version": 3`.
  - `permissions`:
    - `"declarativeNetRequest"`
    - `"declarativeNetRequestWithHostAccess"`
    - `"tabs"`
    - `"scripting"`
    - `"storage"`
    - `"webNavigation"`
  - `host_permissions`:
    - `"http://localhost/*"`
    - `"http://127.0.0.1/*"`
    - `"<all_urls>"` *(diperlukan agar dynamic DNR `modifyHeaders`/`block` bekerja di domain `page_url` mana pun yang dikirim server CT)*.
  - `background`: `{ "service_worker": "background.js" }`.
  - `content_scripts`:
    1. `matches`: `["http://localhost/*", "http://127.0.0.1/*"]`, `js`: `["bridge_localhost.js"]`, `run_at`: `"document_start"`.
    2. `matches`: `["*://*/*__ct_ext=1*"]`, `js`: `["content_isolated.js"]`, `run_at`: `"document_start"`, `all_frames`: `true`.
       - *Perhatikan:* `all_frames: true` **wajib** agar `content_isolated.js` tetap berjalan saat target URL dimuat di dalam `<iframe>` Opsi A pada dashboard!
  - `web_accessible_resources`:
    - Ekspos `widget_main.js` dan `widget.css` ke `"matches": ["<all_urls>"]`.
- [ ] **1.2. Implementasikan aturan `declarativeNetRequest` per tugas di `background.js`:**
  - Ketika ada tugas aktif dengan domain `bareHost` (mencakup `bareHost` dan `www.${bareHost}`), pasang session rules via `chrome.declarativeNetRequest.updateSessionRules()`:
    1. **Rule ID `101` (`modifyHeaders` pada `main_frame` & `sub_frame`):**
       - `condition`: `requestDomains: [bareHost]`, `resourceTypes: ["main_frame", "sub_frame"]`.
       - `action.responseHeaders` (operation: `"remove"`):
         - `x-frame-options`
         - `content-security-policy`
         - `content-security-policy-report-only`
         - `cross-origin-embedder-policy`
         - `cross-origin-opener-policy`
       - *Mengapa penting:* Mengizinkan `<iframe>` di `localhost:8080` memuat origin `target-host`, dan mencegah CSP situs asli memblokir script Google `api.js`.
    2. **Rule ID `102` (`block` subresource situs asli yang tidak diperlukan):**
       - `condition`: `initiatorDomains: [bareHost]`, `excludedRequestDomains: ["google.com", "gstatic.com", "recaptcha.net", "127.0.0.1", "localhost"]`, `resourceTypes: ["stylesheet", "script", "image", "font", "media", "xmlhttprequest", "other"]`.
       - `action`: `{ type: "block" }`.
       - *Mengapa penting:* Halaman asli situs klien tidak perlu mengunduh CSS/JS/gambar beratnya; hanya dokumen HTML awal (supaya browser menetapkan origin = `target-host`) lalu seluruh aset selanjutnya khusus dari Google/reCAPTCHA saja.
  - Saat tugas selesai / di-skip / di-stop: **selalu hapus rule** dengan `removeRuleIds: [101, 102]` agar aktivitas browsing normal Anda tidak pernah terpengaruh.
- [ ] **1.3. Implementasikan `content_isolated.js` (`document_start`) & `widget_main.js`:**
  - Di `content_isolated.js`:
    1. Cek cepat `location.search` mengandung `__ct_ext=1`. Jika tidak, langsung `return`.
    2. Pastikan hanya berjalan pada dokumen target (bukan iframe bersarang `google.com/recaptcha/api2/...`).
    3. Minta data tugas aktif ke `background.js` (`chrome.runtime.sendMessage({ type: 'GET_ACTIVE_TASK' })`).
    4. Begitu terkonfirmasi cocok dengan `taskId` di URL:
       - Panggil `window.stop()` untuk menghentikan parsing HTML situs asli secepat mungkin.
       - Ganti `document.documentElement.innerHTML` dengan kerangka minimal (`<head>`, `<link rel="stylesheet" href="...">` ke `widget.css`, `<div id="ct-card">...<div id="ct-widget"></div>...</div>`).
       - Suntikkan `<script src="${chrome.runtime.getURL('widget_main.js')}">` ke `document.head` (jangan pakai inline `<script>` agar bersih dari potensi restriksi CSP).
       - Kirim config tugas ke `widget_main.js` via `window.postMessage({ source: 'ct-ext-iso', type: 'RENDER', task }, '*')`.
       - Dengarkan balasan dari `widget_main.js` (`READY`, `TOKEN`, `ERROR`, `EXPIRED`, `ACTION_SKIP`, `ACTION_FALLBACK`) dan teruskan ke `background.js` via `chrome.runtime.sendMessage`.
  - Di `widget_main.js` (`MAIN` world):
    1. Dengarkan pesan `RENDER` dari `content_isolated.js`.
    2. Siapkan `window.__ctOnload` dan muat script sesuai tipe captcha (`captchatypes.js`):
       - `v2` / `v2-invisible`: `https://www.google.com/recaptcha/api.js?onload=__ctOnload&render=explicit&hl=en`
       - `v2-enterprise`: `https://www.google.com/recaptcha/enterprise.js?onload=__ctOnload&render=explicit&hl=en`
       - `v3`: `https://www.google.com/recaptcha/api.js?render=${siteKey}` (atau `enterprise.js` untuk `v3-enterprise`) $\rightarrow$ `grecaptcha.ready(() => grecaptcha.execute(siteKey, ...))`.
       - Sertakan fallback ke domain `www.recaptcha.net` bila `www.google.com` gagal/timeout 10–12 detik (seperti di `lib/liveproxy.js`).
    3. Gunakan MutationObserver / interval 250 ms memantau munculnya `iframe` Google di `#ct-widget` (`height > 20`) untuk mengirim event `READY`.
    4. Pada `callback(token)`, `error-callback`, `expired-callback`, kirim event ke `content_isolated.js` lewat `window.postMessage`.
- [ ] **1.4. Uji Kelayakan Wajib (Sebelum Phase 2):**
  - Buat halaman test lokal sederhana (atau uji dengan satu tugas nyata) yang memuat `<iframe src="http(s)://<domain-uji>/?__ct_ext=1&task=test">` di `http://localhost:8080`.
  - Verifikasi hal berikut di **Chrome Desktop** dan **Vivaldi Android**:
    1. Apakah header `X-Frame-Options` & `CSP` terhapus dan iframe berhasil merender widget?
    2. Apakah `grecaptcha` berhasil inisialisasi (`READY` tercapai) di dalam iframe dengan parent `localhost:8080`?
    3. Apakah challenge gambar bisa diklik lancar di layar Android (Vivaldi) maupun Desktop, dan menghasilkan token valid?
    4. **Catat hasilnya:**
       - Jika **berhasil mulus** $\rightarrow$ jadikan **Opsi A (Iframe)** mode default utama.
       - Jika di kondisi tertentu mengalami kendala (*Third-Party Storage Partitioning*, error load, atau challenge berulang berat) $\rightarrow$ pastikan alur **Fallback ke Opsi B** otomatis dan tombol pindah manual selalu siap di Phase 3 & 4.

---

## Phase 2 — Backend Tanpa Proxy & Tanpa Chrome Headless

> **Tujuan Phase 2:** Menyiapkan `ctsolver` (`lib/localmode.js`, `webapp/server.js`, `webapp/session.js`) agar bisa bekerja **tanpa menyalakan Chrome headless** dan **tanpa proxy `8899`**, sambil tetap menjaga struktur kode yang rapi.

### Checklist Phase 2
- [ ] **2.1. Modifikasi `lib/localmode.js`:**
  - Tambah parsing argumen baru (atau mode default `--ext` / `--proxy`):
    - Rekomendasi: dukung `--ext` (atau jadikan mode ekstensi bisa dipilih via `ctsolver start --local --ext` / setting `solveMode`), dan tetap sediakan fallback `--proxy` bila suatu saat dibutuhkan.
    - Atau bila ingin **mode ekstensi menjadi default baru** di `--local`: tambahkan flag `--proxy` untuk mode proxy lama.
  - **Nonaktifkan `warmChrome()` saat mode ekstensi aktif:**
    - Saat `mode === 'ext'`, jangan buat/jalankan `pool.acquire()` (`warmChrome()`) pada startup.
    - Di `actions.chromeStatus()`, kembalikan `{ alive: false, disabled: true, mode: 'ext' }`.
    - Di `actions.quit()`, tetap aman memanggil `pool.shutdown()` (pastikan tidak error bila `pool` belum pernah menyala).
  - Tambah pesan startup yang informatif di terminal:
    - Tampilkan bahwa mode ekstensi aktif, tanpa proxy `8899` dan tanpa Chrome headless.
- [ ] **2.2. Modifikasi `webapp/server.js`:**
  - Teruskan parameter `mode` / info ekstensi dari `localmode.js` ke `WebSession` dan `GET /api/state`.
  - Tambahkan routing endpoint Phase 0 di bawah blok auth `given === token`:
    - `GET /api/ext/task` $\rightarrow$ `json({ task: web.extTask() })`
    - `POST /api/ext/ready` $\rightarrow$ baca `{ taskId, mode }`, panggil `web.onExtReady(taskId, mode)`
    - `POST /api/ext/token` $\rightarrow$ baca `{ taskId, token }`, panggil `web.onExtToken(taskId, token)`
    - `POST /api/ext/action` $\rightarrow$ baca `{ taskId, type }`, panggil `web.onExtAction(taskId, type)`
    - `POST /api/ext/error` $\rightarrow$ baca `{ taskId, code, message }`, panggil `web.onExtError(taskId, code, message)`
  - *Catatan keamanan:* Pastikan semua endpoint `/api/ext/*` tetap mewajibkan `x-ct-token === token`. Karena panggilan dilakukan dari Service Worker ekstensi (`background.js`) yang memiliki `host_permissions` untuk `localhost`/`127.0.0.1`, browser tidak memblokirnya dengan CORS.
- [ ] **2.3. Modifikasi `webapp/session.js`:**
  - Tambah properti `this.solveMode = opts.solveMode || 'ext'` (atau `'proxy'`) dan `this._ext = null` (state tugas ekstensi aktif).
  - Di `snapshot()`:
    - Sertakan `solveMode: this.solveMode`.
    - Sertakan `ext: this._ext ? { taskId, pageUrl, host, targetUrl, siteKey, type, size, enterprise, isV3, modePreference, state, ready, fallbackRequested, error } : null`.
  - Di `_solve(c)`:
    - Jika `this.solveMode === 'ext'`:
      - **Semua tipe didukung (`v2`, `v2-invisible`, `v2-enterprise`, `v3`, `v3-enterprise`) diarahkan ke `this._solveExt(c, info)`!**
      - `_solveHeadless()` dan `_ensureHub()` (`liveproxy.js`) **tidak dipanggil** sama sekali pada `solveMode === 'ext'`.
  - Implementasikan `_solveExt(c, info)`:
    1. Validasi `new URL(c.page_url)` dan bentuk `targetUrl = "${u.protocol}//${u.host}/?__ct_ext=1&task=${taskId}"`.
    2. Set `this._ext = { taskId, br: c.br, pageUrl: c.page_url, host: u.hostname, bareHost: u.hostname.replace(/^www\./, ''), targetUrl, siteKey: c.site_key, type: this.currentType, size: info.widget || 'normal', enterprise: this.currentType.includes('enterprise'), isV3: this.currentType === 'v3' || this.currentType === 'v3-enterprise', modePreference: 'iframe', state: 'menunggu', ready: false, fallbackRequested: false, error: null }`, lalu `this._emit()`.
    3. Tunggu sinyal lewat `this._takeCommand(...)` dengan deadline (mis. 300 detik untuk `v2`, 60 detik untuk `v3`) untuk event:
       - `ext_token`: verifikasi `cmd.taskId === taskId`, lalu panggil `await this._submit(c, cmd.token)`.
       - `ext_skip` / `skip`: panggil `await worker.captchaSkipped(this.session, c)`.
       - `ext_fallback`: ubah `this._ext.modePreference = 'popup'`, reset `ready = false`, dan `this._emit()`.
       - `ext_error`: catat `this.lastError`; khusus `v3` yang mendapat `captcha-load-error`, Anda dapat meniru logika `captcha.js` (ubah `size` ke `'normal'` dan muat ulang, atau fallback ke Opsi B jika error berasal dari iframe).
       - `stop`: hentikan bersih.
    4. Di blok `finally`, set `this._ext = null` dan `this._emit()`.

---

## Phase 3 — Logika Lengkap Ekstensi (Opsi A, Fallback Opsi B, & Runner `v3`)

> **Tujuan Phase 3:** Menjadikan ekstensi tangguh untuk sesi kerja panjang di **Chrome Desktop** maupun **Vivaldi Android**, termasuk auto-fallback Opsi A $\rightarrow$ Opsi B dan pengerjaan `v3` tanpa headless.

### Checklist Phase 3
- [ ] **3.1. Implementasikan sinkronisasi status tugas di `background.js` & `bridge_localhost.js`:**
  - Hindari polling agresif ketika solver tidak aktif:
    - Ketika tab dashboard `localhost` menerima update `state` dari `/api/state`, `app.js` mengirim event `CT_EXT_TASK_UPDATE` (`extTask` atau `null`) lewat `window.postMessage` ke `bridge_localhost.js` $\rightarrow$ `background.js`.
    - Dengan begitu `background.js` menerima tugas baru secara **instan (event-driven)** tanpa delay!
    - Simpan juga fallback fetch `GET /api/ext/task` saat service worker baru bangun (*wake up*) agar state tidak hilang kalau service worker MV3 sempat tidur.
- [ ] **3.2. Kelola siklus hidup tugas di `background.js`:**
  - Saat menerima tugas baru (`task.taskId !== activeTask?.taskId`):
    1. Simpan `activeTask = task` dan `dashboardTabId` (tab ID pengirim dari `bridge_localhost.js`).
    2. Pasang session rules DNR (`Rule 101` & `Rule 102`) untuk `task.bareHost`.
    3. Jika `task.isV3 === true`:
       - Jalankan di **iframe tersembunyi/mini Opsi A** di dashboard (atau bila gagal, buka tab background `chrome.tabs.create({ url: task.targetUrl, active: false })`), tunggu `grecaptcha.execute()`, kirim token ke `/api/ext/token`, lalu bersihkan.
    4. Jika `task.isV3 === false` (`v2` / interaktif):
       - Secara default (`modePreference === 'iframe'`), **biarkan Dashboard merender `<iframe src="${task.targetUrl}">` (Opsi A)**.
       - Pasang watchdog timer di `background.js` / `app.js` (misal 10 detik sejak iframe mulai dimuat): jika belum menerima `READY` atau menerima `ERROR` (`captcha-load-error` / `iframe-blocked`), **otomatis picu fallback ke Opsi B**!
  - Saat tugas berakhir (`task === null` atau berganti ke `taskId` baru):
    1. Tutup popup/tab Opsi B milik `activeTask` jika masih terbuka (`chrome.windows.remove` atau `chrome.tabs.remove`).
    2. Jika sempat pindah tab di Android (Opsi B), kembalikan fokus ke `dashboardTabId` via `chrome.tabs.update(dashboardTabId, { active: true })`.
    3. Hapus session rules DNR (`[101, 102]`).
- [ ] **3.3. Implementasikan Opsi B lintas perangkat (Chrome Desktop vs Vivaldi Android):**
  - Buat fungsi `openOptionB(task)` di `background.js`:
    1. **Coba Desktop Floating Popup lebih dulu (jika `chrome.windows?.create` tersedia):**
       ```js
       const win = await chrome.windows.create({
         url: task.targetUrl,
         type: 'popup',
         width: 430,
         height: 620,
         focused: true,
       });
       ```
       Simpan `openedWindowId = win.id` dan `openedTabId = win.tabs?.[0]?.id`.
    2. **Fallback Tab Terkelola (untuk Vivaldi Android atau bila `windows.create` gagal/ditolak):**
       - Di Vivaldi Android, `chrome.windows.create({ type: 'popup' })` bisa melempar error atau tidak berfungsi sebagai jendela terpisah.
       - Bungkus langkah (1) dalam `try/catch`; saat masuk `catch` (atau jika UA `Android`), panggil:
         ```js
         const tab = await chrome.tabs.create({ url: task.targetUrl, active: true });
         ```
         Simpan `openedTabId = tab.id`.
    3. **Auto-close begitu selesai:**
       - Begitu `background.js` menerima `TOKEN` atau `ACTION_SKIP` dan selesai mengirim ke `POST /api/ext/token` (atau `/api/ext/action`):
         - Jika `openedWindowId`: `await chrome.windows.remove(openedWindowId)`
         - Else if `openedTabId`: `await chrome.tabs.remove(openedTabId)` lalu `await chrome.tabs.update(dashboardTabId, { active: true })` (dalam `try/catch`).
- [ ] **3.4. Tangani edge case kegagalan muat jaringan (domain mati / NXDOMAIN / timeout):**
  - Pasang listener `chrome.webNavigation.onErrorOccurred` di `background.js` untuk URL yang cocok dengan `activeTask.targetUrl`.
  - Jika terjadi error jaringan (`net::ERR_NAME_NOT_RESOLVED`, `net::ERR_CONNECTION_REFUSED`, dll.), segera kirim `POST /api/ext/error` agar UI dashboard menampilkan pesan jelas dan tombol **Skip** langsung aktif (atau auto-skip jika dikonfigurasi).

---

## Phase 4 — Pembaruan Dashboard Web UI (`webapp/public/`)

> **Tujuan Phase 4:** Menghadirkan pengalaman kerja satu layar di dashboard `localhost:8080` yang bersih, responsif untuk layar HP (Vivaldi Android) maupun desktop, tanpa panduan proxy bila ekstensi aktif.

### Checklist Phase 4
- [ ] **4.1. Tambah deteksi ekstensi & bridge event di `webapp/public/app.js`:**
  - Saat `boot()`, kirim `CT_EXT_INIT` (`token`, `baseUrl`) via `window.postMessage` dan dengarkan balasan `CT_EXT_HELLO` dari `bridge_localhost.js`.
  - Simpan flag `extInstalled` (dengan retry beberapa kali dalam 1–2 detik pertama karena service worker kadang butuh waktu bangun).
  - Pada setiap `poll()` `/api/state`, bila `state.ext` ada, kirim `CT_EXT_TASK_UPDATE` ke `bridge_localhost.js` (hanya saat `taskId` atau `modePreference` berubah agar hemat CPU).
- [ ] **4.2. Rancang tampilan Opsi A (Iframe) + Kontrol Fallback di `webapp/public/index.html` & `app.css`:**
  - Tambahkan blok `#extPanel` di dalam `<main class="board">` (di atas/menggantikan `#captchaArea` kosong saat ada tugas ekstensi):
    - Header ringkas: nama domain `ext.host`, badge tipe (`v2` / `v2-enterprise` / `v3`), indikator mode (`Iframe` vs `Popup/Tab`).
    - **Kontainer Opsi A (`#extIframeWrap`):**
      - `<iframe id="extFrame" sandbox="allow-scripts allow-same-origin allow-forms allow-popups"></iframe>`
      - *Penting:* Pastikan atribut `sandbox` mengizinkan `allow-scripts allow-same-origin allow-forms allow-popups` (atau jangan pakai atribut `sandbox` sama sekali agar Google reCAPTCHA tidak dibatasi fitur browser seperti storage/popup audio challenge). **Saran terbaik: JANGAN pasang atribut `sandbox` pada `<iframe id="extFrame">`**.
      - Atur tinggi responsif di `app.css` (mis. `min-height: 520px; width: 100%; border: 0; border-radius: 12px;`) agar grid 3×3 / 4×4 reCAPTCHA muat nyaman di layar Vivaldi Android tanpa terpotong horizontal!
    - Bar aksi cepat di bawah/atas iframe:
      - Tombol **Lewati (`Skip`)** $\rightarrow$ `POST /api/skip`
      - Tombol **Muat Ulang** $\rightarrow$ reload `extFrame.src` dengan cache-buster baru
      - Tombol **Buka Popup / Tab (Opsi B)** $\rightarrow$ minta fallback manual (`POST /api/ext/action { type: 'fallback' }`)
  - Ketika `ext.isV3 === true`: tampilkan ringkasan status *"Menyelesaikan reCAPTCHA v3 otomatis via ekstensi…"* (dan gunakan iframe tersembunyi `1x1 px` di DOM tanpa mengganggu tampilan).
  - Ketika `ext.modePreference !== 'iframe'` (sedang di Opsi B): sembunyikan `#extIframeWrap`, tampilkan pesan *"Verifikasi dibuka di jendela/tab ekstensi — akan kembali otomatis setelah selesai"*, beserta tombol **Buka Ulang Opsi B** bila pengguna tidak sengaja menutup popup/tab.
- [ ] **4.3. Bersihkan UI mode lama saat `solveMode === 'ext'`:**
  - Jika `state.solveMode === 'ext'`:
    - Pastikan `#livePanel` dan `#liveMirror` selalu `hidden = true` (tidak memanggil `checkProxy()` ke `http://${live.host}/__ct/state` yang bakal gagal bila tanpa proxy!).
    - Jika `extInstalled === false`, tampilkan kartu peringatan ringan di dashboard dengan tombol/instruksi cara mengaktifkan ekstensi `extension/` di Chrome Desktop & Vivaldi Android.
  - Jika `solveMode === 'proxy'` (bila opsi proxy tetap dipertahankan sebagai cadangan): UI lama berjalan seperti biasa.

---

## Phase 5 — Pemasangan di Kedua Browser, Pengujian End-to-End, & Build Ulang

### Checklist Phase 5
- [ ] **5.1. Pasang ekstensi di Chrome Desktop:**
  1. Buka `chrome://extensions`.
  2. Aktifkan **Developer mode** (pojok kanan atas).
  3. Klik **Load unpacked**, arahkan ke folder `/root/workspace/Android/ct-projects/ct-cli/extension`.
  4. Pastikan status Service Worker aktif tanpa error di console.
- [ ] **5.2. Pasang ekstensi di Vivaldi Android:**
  1. Buka `vivaldi://extensions` di Vivaldi Android.
  2. Aktifkan **Developer mode**.
  3. Pilih folder `extension/` (atau buat arsip `.zip` / `.crx` jika pemilih file Android membutuhkan file tunggal — Anda bisa menambah skrip kecil di `ct-cli` untuk mengemas `dist/ctsolver-ext.zip` agar mudah dipilih dari penyimpanan Android).
  4. Pastikan Vivaldi diizinkan mengakses `http://localhost:8080`. *(Jika server `ctsolver` berjalan di perangkat lain dan diakses HP via USB, jalankan `adb reverse tcp:8080 tcp:8080` agar HP tetap membuka `http://localhost:8080` tanpa perlu mengizinkan LAN IP).*
- [ ] **5.3. Matriks Pengujian End-to-End:**
  - [ ] Jalankan `ctsolver start --local` dalam mode ekstensi $\rightarrow$ cek proses OS (`ps aux | grep chrome`) memastikan **tidak ada proses Chrome headless** yang diluncurkan.
  - [ ] Cek browser **tidak memakai proxy apa pun** (proxy = Direct/None).
  - [ ] Uji tugas **reCAPTCHA v2** lewat **Opsi A (Iframe)** di Chrome Desktop: checkbox muncul $\rightarrow$ selesaikan gambar $\rightarrow$ token terkirim otomatis $\rightarrow$ statistik `solved` bertambah $\rightarrow$ tugas berikutnya muncul di iframe tanpa reload halaman dashboard.
  - [ ] Uji tugas **reCAPTCHA v2** lewat **Opsi A (Iframe)** di **Vivaldi Android**: pastikan ukuran iframe pas di viewport mobile, tap tile responsif, submit otomatis kembali menunggu tugas baru.
  - [ ] Uji **Fallback Opsi B**: klik tombol *Buka Popup (Opsi B)* (atau simulasikan error iframe) $\rightarrow$ di Chrome Desktop terbuka popup window dan tertutup otomatis setelah token dikirim; di Vivaldi Android terbuka tab aktif dan tertutup otomatis lalu fokus kembali ke tab dashboard.
  - [ ] Uji tugas **reCAPTCHA v3 / v3-enterprise** (jika mendapat tugas v3): token otomatis didapat ekstensi & tersubmit tanpa Chrome headless.
  - [ ] Uji tombol **Skip**, **Stop**, **Start ulang**, **Logout**, dan **Quit** $\rightarrow$ pastikan tidak ada rule DNR `101`/`102` yang tersisa di ekstensi (browsing situs normal tetap normal).
- [ ] **5.4. Build ulang binary `ctsolver` (arm64) & install lokal:**
  - (Opsional) Jika ingin `ctsolver` bisa mengecek/mengekspor folder `extension/` ke disk, tambahkan langkah penyalinan di `build.js` atau perintah `ctsolver ext path`.
  - Jalankan:
    ```bash
    cd /root/workspace/Android/ct-projects/ct-cli
    node build.js
    ./dist/ctsolver install --from ./dist/ctsolver
    ```
  - Uji jalankan binary terpasang: `ctsolver start --local`.

---

## Ringkasan Catatan Teknis Agar Tidak Terjebak Saat Ngoding

1. **Jangan gunakan atribut `sandbox` pada `<iframe id="extFrame">`**: Google reCAPTCHA memerlukan akses storage/popup penuh di dalam frame-nya sendiri; `sandbox` sering membuat widget rusak atau ditolak.
2. **Jangan sisipkan `<script>` inline di `content_isolated.js`**: Gunakan `widget_main.js` sebagai file eksternal via `chrome.runtime.getURL('widget_main.js')` (terdaftar di `web_accessible_resources`) dan berkomunikasi lewat `window.postMessage`.
3. **Wajib bedakan `chrome.windows.create` (Desktop) vs `chrome.tabs.create` (Vivaldi Android)**: Selalu bungkus `chrome.windows.create` dengan `try/catch` agar ekstensi tidak crash di Vivaldi Android saat masuk mode fallback Opsi B.
4. **Selalu bersihkan Session Rules DNR (`[101, 102]`)** saat tugas selesai, di-skip, di-stop, maupun saat service worker ekstensi restart agar keamanan header (`CSP`/`X-Frame-Options`) situs lain saat Anda browsing biasa tidak ikut terhapus.
5. **Prioritas pengujian ada di Phase 1.4**: Uji Opsi A (`<iframe>`) dengan sitekey CT sesungguhnya sebelum memoles UI Phase 4, sehingga Anda langsung tahu apakah Opsi A stabil 100% di Chrome Desktop & Vivaldi Android atau perlu mengaktifkan auto-fallback Opsi B lebih agresif.
