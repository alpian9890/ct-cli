# Rencana Perbaikan Bug & Lifecycle Mode Ekstensi `ctsolver`

Dokumen ini berisi hasil analisis akar masalah terhadap bug yang ditemukan saat uji coba mode Chrome Extension, beserta rencana perbaikan bertahap (**checkpoint**) untuk Anda kerjakan.

---

## 1. Hasil Analisis Akar Masalah

Dari pemeriksaan seluruh kode di `extension/`, `webapp/session.js`, `webapp/server.js`, `webapp/public/app.js`, dan `webapp/public/index.html`, ditemukan penyebab pasti dari kedua bug yang Anda alami serta beberapa celah lifecycle lainnya:

### Masalah A — Buka Popup / Tab Baru Membuat Dashboard Langsung Meminta Tugas Baru
Penyebab utamanya ada **3 titik yang saling memicu**:

1. **`webNavigation.onErrorOccurred` + `window.stop()` memicu Auto-Skip seketika (`extension/background.js:233-242`, `extension/content_isolated.js:62`, `webapp/session.js:531-541`):**
   - Ketika Anda menekan tombol **Popup (Opsi B)**, ekstensi membuka jendela/tab baru (`frameId === 0`) ke `targetUrl`.
   - `content_isolated.js` memanggil `window.stop()` saat navigasi baru berjalan. Pada top-level tab/popup (`frameId === 0`), penghentian ini membuat Chrome menembakkan event `chrome.webNavigation.onErrorOccurred` dengan error `net::ERR_ABORTED`.
   - `background.js:233-242` menangkap event tersebut lalu mengirim `POST /api/ext/error` (`code: 'navigation-error'`).
   - Di `webapp/session.js:531-541`, handler `ext_error` **hanya mengecualikan `code === 'iframe-blocked'`** — semua kode error lain (termasuk `navigation-error`!) **langsung memanggil `worker.captchaSkipped()` dan memutar loop `_run()` untuk meminta tugas baru**, padahal Anda baru saja membuka popup untuk mengerjakan captcha!
   - *(Pada Opsi A iframe, event itu kebetulan terabaikan karena `frameId !== 0`, sehingga bug ini langsung muncul saat Anda pindah ke Opsi B.)*

2. **Iframe Opsi A Tidak Dimatikan Saat Pindah ke Opsi B (`webapp/public/app.js:484-500`):**
   - Saat berpindah ke Opsi B (`usePopup === true`), `app.js` hanya menyembunyikan `#extFrameWrap` (`wrap.hidden = true`) tanpa mengosongkan `$('#extFrame').src = 'about:blank'`.
   - Akibatnya iframe Opsi A masih hidup di latar belakang dan tetap bisa mengirim event `ERROR` / `navigation-error` yang ikut memicu skip di `session.js`.

3. **Guard `_extMatch(taskId)` Terlalu Longgar (`webapp/session.js:418-420`):**
   - `_extMatch` mengembalikan `true` bila `!taskId` (kosong). Pesan error/skip tanpa `taskId` valid dari sesi sebelumnya berisiko mengenai tugas yang sedang aktif.

---

### Masalah B — Auto-Klik / Widget Terganggu Hingga Berubah ke Verifikasi Suara (Audio)
Ada **4 penyebab teknis** yang membuat widget di dalam iframe tampak terklik/terpicu berulang atau meleset ke tombol audio reCAPTCHA:

1. **Skrip & Aset Situs Asli Tidak Diblokir + `window.stop()` Terlambat (`extension/background.js:15-17`, `extension/content_isolated.js:46-63`):**
   - Di `background.js`, rule pemblokir subresource situs target dihapus dengan alasan takut memblokir `widget_main.js` (`chrome-extension://`).
   - Sementara di `content_isolated.js`, `window.stop()` baru dipanggil **setelah** menunggu balasan asinkron `chrome.runtime.sendMessage('CT_EXT_GET_TASK')`.
   - Selama jeda asinkron itu, HTML & `<script>` situs asli (mis. auto-focus, keyboard shortcut, tracker, atau script captcha bawaan situs) sudah sempat dimuat dan dieksekusi! Mengganti `document.documentElement.innerHTML` **tidak menghapus event listener** yang sudah terpasang di `window` maupun `document`, sehingga skrip situs asli tetap berjalan di latar dan bisa memicu fokus/klik liar.

2. **Potensi Double-Render & Tabrakan `api.js` (`extension/content_isolated.js:95-103`, `extension/widget_main.js:32-43` & `135-150`):**
   - `content_isolated.js` mengirim `RENDER` lewat `setTimeout(..., 0)` dan juga membalas `HELLO` dari `widget_main.js`.
   - Di `widget_main.js`, `withFallback()` menyetel `done = false; render();` dan menambahkan `<script src="https://www.recaptcha.net/...">` tanpa membersihkan script Google pertama maupun `#ct-widget`, sehingga dua `grecaptcha` berisiko aktif bersamaan.

3. **Tinggi Iframe `540px` Terpotong & `#captchaArea` Kosong Mendorong Layout (`webapp/public/index.html:48` & `114-138`, `webapp/public/app.js:203-213`):**
   - Di `app.js:203-213`, selama tugas ekstensi berjalan, `state.current` bernilai truthy (`showEmpty = false`), sehingga `<div id="captchaArea">` (tinggi minimal `220px`) dan `<img id="captchaImg">` (tanpa `src`) **tetap tampil** di bawah `#extPanel`!
   - Ditambah `#extFrame` hanya setinggi `540px` sementara popup grid reCAPTCHA (`bframe`) butuh ~`600px+` ruang vertikal di bawah checkbox. Saat layar sempit (Vivaldi Android) atau `poll()` 400 ms memperbarui elemen di atas iframe, posisi scroll/layout bisa bergeser saat jari mengetuk sehingga ketukan meleset ke tombol **Audio (`🎧`)** di kiri bawah challenge, atau memicu interaksi berulang yang dicurigai reCAPTCHA.

4. **Tombol "Muat ulang" (`#extReload`) di Dashboard Tidak Berfungsi (`webapp/public/app.js:427-432`):**
   - Handler `#extReload` hanya mereset `extFrameUrl = null`, padahal `renderExt()` mengecek `extLastTaskKey`. Jadi mengklik Muat ulang di dashboard tidak memuat ulang iframe.

---

### Masalah C — *"Your computer or network may be sending automated queries"* (Terkonfirmasi Masalah Reputasi IP)
*(Terkonfirmasi dari uji coba Anda langsung di `https://www.google.com/recaptcha/api2/demo` tanpa `ctsolver`: pada IP yang sama masalah tetap muncul, sedangkan pada perangkat dengan IP berbeda demo berhasil lancar tanpa masalah. Artinya akar penyebab utamanya **bukan** bug ekstensi/iframe, melainkan **IP yang sedang dipakai sudah ter-flag oleh Google**.)*

Faktor yang mempercepat IP ter-flag serta hal di `ct-cli` yang tetap perlu dijaga agar IP bersih tidak ikut tercemar:

1. **Riwayat Pengujian Berulang & Chrome Headless Sebelumnya (`browser.js` + `captcha.js` + `localmode.js` lama):**
   - Banyaknya uji coba captcha berturut-turut pada IP yang sama ditambah pemakaian `chrome-headless-shell` sebelumnya (`--headless`, profil sementara di `browser.js:235`, `--remote-debugging-port`, serta `autoClick` CDP di `captcha.js`) cepat memicu flag BotGuard Google pada IP publik.
2. **Faktor Sekunder di Kode `ct-cli` yang Tetap Perlu Dirapikan (Mencegah Spam Request ke Google):**
   - Bug **Masalah A** (auto-skip cepat) dan **Masalah B** (double-render) bisa menembak `api.js` / `anchor` berulang kali dalam waktu singkat pada IP yang sama.
   - Mode proxy lama (`lib/liveproxy.js:383`) memaksa `http://` (bukan `https://`), dan pada Opsi A nested iframe `localhost` memiliki *Third-Party Storage Partitioning* yang membuat kepercayaan awal lebih rendah dibanding top-level tab (Opsi B) apabila IP mulai sensitif.

---

### Masalah D — `reCAPTCHA v3` Tidak Pernah Terselesaikan (`Solved`) di Mode Web UI
Dari penelusuran kode, `reCAPTCHA v3` / `v3-enterprise` **memang tidak pernah bisa terselesaikan** baik di mode ekstensi saat ini maupun di mode headless sebelumnya karena bug konkret berikut:

1. **Di Mode Ekstensi Saat Ini — Halaman `v3` Tidak Pernah Dibuka oleh Siapa Pun (`webapp/public/app.js:463-499`, `extension/background.js:162`, `webapp/session.js:486`):**
   - Di `webapp/session.js:486`, tugas `v3` diset `modePreference: 'iframe'` dan `isV3: true`.
   - Di `webapp/public/app.js:463` & `493`: `const hiddenV3 = !!ext.isV3;`, lalu `if (!usePopup && !hiddenV3)` — **`app.js` melewatkan pengisian `extFrame.src` untuk tugas `v3`!**
   - Di `extension/background.js:162`: `if (task.modePreference && task.modePreference !== 'iframe')` — **`background.js` juga tidak membuka tab/popup untuk `v3` karena `modePreference` masih `'iframe'`!**
   - **Akibatnya:** Baik iframe maupun tab ekstensi **tidak ada satu pun yang memuat `targetUrl`**. Dashboard hanya menampilkan *"reCAPTCHA v3 diselesaikan otomatis oleh ekstensi…"* lalu diam hingga timeout 90 detik (`timeout menunggu ekstensi`) dan men-skip tugas.

2. **Di `extension/widget_main.js` — Namespace `grecaptcha.enterprise` & Field `action` (`extension/widget_main.js:50, 79-82`, `webapp/session.js:485`):**
   - Pada `v3-enterprise` (dan `v2-enterprise`), script `enterprise.js` menaruh API di **`grecaptcha.enterprise.ready(...)` dan `grecaptcha.enterprise.execute(...)`**, bukan langsung di `grecaptcha.execute(...)` seperti yang ditulis di `widget_main.js:80-81`.
   - Di `webapp/session.js:485`, `action` dikosongkan (`action: ''`), tidak meneruskan field `c.action` / `c.v3_action` bila dikirim server CT.
   - Di `extension/widget_main.js:170-180`, watcher `READY` mencari `iframe` dengan `height > 20` di dalam `#ct-widget`, sedangkan `v3` memakai badge melayang di luar `#ct-widget` (tidak pernah mengirim `READY`).

3. **Di Mode Headless Lama (`webapp/session.js:583` & `captcha.js:110-118`) — Catatan Historis:**
   - Sebelum mode ekstensi ada, `_solveHeadless()` memanggil `captcha.bukaCaptcha(..., { mode: 'v3', widgetSize: 'invisible' })`, sedangkan `captcha.js:110-118` hanya memanggil `grecaptcha.render(..., { size: 'invisible' })` **tanpa pernah memanggil `grecaptcha.execute()`**, sehingga token `v3` tidak pernah keluar sampai timeout.

---

### Masalah Lifecycle Tambahan yang Perlu Sekalian Dirapikan

- **Tidak ada listener penutupan manual Opsi B (`chrome.tabs.onRemoved` / `chrome.windows.onRemoved`):** Jika user menutup popup/tab Opsi B secara manual, `background.js` dan dashboard tidak menyadarinya.
- **Konflik `CT_EXT_TASK_UPDATE` vs Tab Tersembunyi (Vivaldi Android):** Saat berpindah ke tab Opsi B di Android, tab dashboard berada di latar belakang; sinkronisasi tugas baru harus selalu dikendalikan oleh `background.js` + `GET /api/ext/task` supaya popup/tab tidak bergantung penuh pada timer tab dashboard yang bisa di-throttle OS Android.
- **Belum ada pengaturan / preferensi default mode di UI (Opsi A Iframe vs Opsi B Popup/Tab):** Jika suatu sitekey atau IP sensitif diblokir Google saat di dalam nested iframe, user sebaiknya bisa memilih **Opsi B (Top-Level Popup/Tab)** di `Settings`.
- **Status bug lain belum teruji penuh:** Masalah A, B, dan D sudah teridentifikasi di kode, namun masih perlu verifikasi langsung setelah perbaikan selesai pada IP yang bersih.

---

## 2. Rencana Checkpoint Perbaikan

Kerjakan berurutan dari **Checkpoint 1** sampai **Checkpoint 7**.

---

### Checkpoint 1 — Hentikan Auto-Skip Palsu & Kunci Lifecycle Tugas (`webapp/session.js`, `extension/background.js`)
**Target:** Membuka Opsi B (Popup / Tab Baru) atau membuka tab lain **tidak pernah** membuat `ctsolver` otomatis meng-skip dan meminta tugas baru.

- [ ] **1.1. Perketat `_extMatch(taskId)` di `webapp/session.js`:**
  - Ubah baris 418–420 dari:
    `return !taskId || !this._ext || this._ext.taskId === taskId;`
    menjadi wajib cocok persis:
    `return Boolean(taskId && this._ext && this._ext.taskId === taskId);`
  - Pastikan semua pemanggil (`onExtReady`, `onExtToken`, `onExtAction`, `onExtError`) mengirim `taskId` non-kosong.

- [ ] **1.2. Jangan Auto-Skip pada `ext_error` Non-Fatal di `webapp/session.js:_solveExt()`:**
  - Di blok `if (cmd.type === 'ext_error' && cmd.taskId === taskId)` (baris 531–541):
    - Jika `modePreference === 'iframe'` dan muncul error (`iframe-blocked`, `captcha-load-error`, `render-error`, `navigation-error`), **jangan memanggil `worker.captchaSkipped()`!** Sebaliknya:
      - Catat `this.lastError`,
      - Ubah `this._ext.modePreference = 'popup'`, `this._ext.state = 'fallback'`, `this._ext.ready = false`, lalu `this._emit()` agar otomatis pindah ke Opsi B (atau tetap menunggu user memilih Muat ulang / Popup / Lewati).
    - Jika sudah di mode `'popup'`/`'tab'` (`Opsi B`) lalu muncul `navigation-error` (`net::ERR_ABORTED`) atau `captcha-load-error`, tampilkan pesan error di `this._ext.error` / `this.lastError` dan **tetap tunggu** di loop `_solveExt` sampai user menekan **Lewati**, **Muat ulang**, atau token berhasil dikirim (atau hingga `deadline` timeout tercapai).
    - Hanya skip otomatis bila user menekan **Lewati** (`skip`) atau timeout penuh habis.

- [ ] **1.3. Perbaiki `webNavigation.onErrorOccurred` di `extension/background.js`:**
  - Di listener `chrome.webNavigation.onErrorOccurred` (baris 233–242):
    - **Abaikan** `d.error === 'net::ERR_ABORTED'` (ini error normal akibat `window.stop()` atau pembatalan navigasi).
    - **Abaikan** juga bila `activeTask` untuk `taskId` di URL sudah masuk tahap `ready` atau sudah dirender oleh `content_isolated.js`.
    - Tambahkan filter URL yang mencocokkan `task=<activeTask.taskId>` agar navigasi dari tab lain tidak ikut melapor ke tugas aktif.

- [ ] **1.4. Pastikan `openOptionB` tidak bentrok ketika pindah dari Opsi A ke Opsi B:**
  - Di `background.js`: simpan flag `pageBuiltForTaskId` ketika `content_isolated.js` melapor widget/halaman sedang dimuat, dan jangan kirim `CT_EXT_EVENT` error palsu saat frame Opsi A ditutup untuk pindah ke Opsi B.

- **Verifikasi CP1:**
  - Jalankan tugas `v2` di Opsi A, klik tombol **Popup** (Opsi B), lalu buka juga satu tab baru kosong lainnya di browser.
  - Pastikan terminal & dashboard **tetap bertahan pada tugas yang sama** (status `Mengerjakan`, `stats.skipped` tidak bertambah, `taskId` tidak berubah) hingga Anda benar-benar menyelesaikan captcha atau menekan **Lewati**.

---

### Checkpoint 2 — Bersihkan Situs Asli Total & Cegah Double-Render Widget (`extension/background.js`, `extension/content_isolated.js`, `extension/widget_main.js`)
**Target:** Tidak ada skrip situs asli yang ikut berjalan, tidak ada `grecaptcha` ganda, dan tidak ada pemicu klik/fokus liar.

- [ ] **2.1. Pasang Kembali Blokir Subresource Situs Target yang Aman untuk `chrome-extension://` di `extension/background.js`:**
  - Tambah `RULE_BLOCK_SUBRESOURCES = 102` di `installRules(task)` dan hapus `[RULE_HEADERS, RULE_BLOCK_SUBRESOURCES]` di `clearRules()`:
    ```js
    {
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
          '127.0.0.1', 'localhost',
        ],
        resourceTypes: [
          'script', 'stylesheet', 'image', 'font',
          'media', 'xmlhttprequest', 'fetch', 'ping', 'websocket', 'other',
        ],
      },
    }
    ```
  - **Mengapa aman:** `urlFilter: 'http*'` hanya mencocokkan `http://` dan `https://`, sehingga `chrome-extension://.../widget_main.js` dan `widget.css` **tidak pernah diblokir**! Sementara seluruh JS/CSS/XHR milik situs target (`contoh.com` maupun CDN pihak ketiga selain Google reCAPTCHA) langsung terblokir di layer jaringan sebelum dieksekusi.

- [ ] **2.2. Hentikan Parsing Secara Sinkron di `extension/content_isolated.js`:**
  - Begitu lolos pengecekan `location.search.includes('__ct_ext=1')` dan bukan domain Google:
    - Langsung panggil `try { window.stop(); } catch {}` **sebelum** memanggil `chrome.runtime.sendMessage({ type: 'CT_EXT_GET_TASK' })`!
    - Kosongkan/sembunyikan `document.documentElement` sementara (`document.documentElement.innerHTML = '<head></head><body></body>'`) sebelum memanggil `sendMessage`, agar tidak ada HTML/inline script situs asli yang sempat dirender atau diklik saat menunggu balasan IPC.
  - Hapus pengiriman `RENDER` ganda di `build()`:
    - Simpan `currentTask = task`, suntikkan `widget_main.js`, lalu biarkan **satu jalur handshake** saja (`widget_main.js` kirim `HELLO` $\rightarrow$ `content_isolated.js` balas `RENDER` sekali saja, dengan fallback `setTimeout` hanya jika `HELLO` belum diterima).

- [ ] **2.3. Rapikan `extension/widget_main.js` agar Bebas Widget Ganda:**
  - Di `render()`:
    - Bersihkan `targetEl().innerHTML = ''` sebelum memanggil `grecaptcha.render(...)`.
    - Simpan ID interval (`whenReady`, `render`) agar bisa di-`clearInterval` bersih jika `withFallback()` dipanggil.
    - Di `withFallback()`: cek dulu apakah `document.querySelector('script[data-ct-recaptcha]')` sudah ada, hapus script lama sebelum menyuntikkan `www.recaptcha.net`, dan pastikan `grecaptcha.render` tidak dipanggil dua kali pada elemen yang sama.
  - Tambahkan pengaman agar `TOKEN` hanya dikirim **sekali per dokumen** (`if (tokenSent) return; tokenSent = true;`).

- **Verifikasi CP2:**
  - Cek DevTools Network & Console di dalam iframe/popup target: pastikan **hanya** dokumen awal target, `widget.css`, `widget_main.js`, dan aset `google.com`/`gstatic.com` yang termuat (0 JS dari domain target).
  - Uji menyelesaikan beberapa captcha gambar berturut-turut: pastikan tidak ada klik liar, widget tidak reload sendiri, dan challenge tidak tiba-tiba berubah ke mode audio kecuali tombol audio memang Anda klik.

---

### Checkpoint 3 — Sinkronisasi Opsi A vs Opsi B & Penutupan Tab/Popup yang Rapi (`webapp/public/app.js`, `extension/background.js`)
**Target:** Iframe Opsi A dan Popup/Tab Opsi B tidak pernah aktif bersamaan, tombol Muat ulang bekerja nyata, dan penutupan manual popup/tab tertangani bersih.

- [ ] **3.1. Kosongkan `extFrame.src` Saat Tidak Menggunakan Iframe (`webapp/public/app.js:484-500`):**
  - Saat `usePopup || hiddenV3` bernilai `true` (atau saat `!isExt || !ext`):
    - Pastikan `const frame = $('extFrame'); if (frame && frame.src !== 'about:blank') frame.src = 'about:blank';` dan reset `extLastTaskKey = null;`.
  - Dengan begitu iframe Opsi A langsung mati total ketika pindah ke Opsi B atau ketika tugas selesai.

- [ ] **3.2. Perbaiki Tombol `#extReload` di `webapp/public/app.js:427-432`:**
  - Saat `#extReload` diklik:
    - Reset `extLastTaskKey = null;` (bukan hanya `extFrameUrl = null`), atau langsung set `$('extFrame').src = state.ext.targetUrl + '&_=' + Date.now();`.
    - Jika sedang berada di mode `popup`/`tab` (Opsi B) atau ingin mereload Opsi B, kirim pesan ke ekstensi untuk memuat ulang tab Opsi B atau buka ulang `openOptionB`.

- [ ] **3.3. Tambah Listener `onRemoved` & Perbaiki Fokus Tab di `extension/background.js`:**
  - Daftarkan `chrome.tabs.onRemoved` dan `chrome.windows.onRemoved`:
    - Jika user menutup popup/tab Opsi B secara manual (`tabId === openedTabId` atau `windowId === openedWindowId`), reset `openedTabId = null` / `openedWindowId = null`, lalu kembalikan fokus ke `dashboardTabId` (jika di Vivaldi Android). **Jangan** auto-skip tugas — user masih bisa menekan tombol **Popup** lagi atau **Lewati** di dashboard.
  - Pada `CT_EXT_EVENT` (`ev.kind === 'token'` atau `ev.action === 'skip'`):
    - Selalu kirim ke `api('/api/ext/...')` lalu jalankan `closeOptionB()` & `clearRules()` di blok `finally` supaya popup/tab tetap tertutup bersih meski jaringan localhost sempat lambat.
    - Pastikan `ev.mode` pada `READY` di `content_isolated.js` membedakan apakah sedang berjalan di iframe (`window.self !== window.top ? 'iframe' : 'popup'`), sehingga jika Opsi B aktif, `onExtReady` di `session.js` tidak salah menimpa `modePreference` kembali jadi `'iframe'`!
    *(Catatan: di `content_isolated.js:38` saat ini hardcoded `mode: 'iframe'`! Ubah menjadi `window.self !== window.top ? 'iframe' : 'popup'`.)*

- [ ] **3.4. Pastikan `background.js` Tetap Sinkron Saat Tab Dashboard di Latar Belakang (Vivaldi Android):**
  - Tambahkan polling cadangan ringan (hanya saat `activeTask` masih ada dalam mode `popup`/`tab`, misal tiap 1500 ms cek `GET /api/ext/task`) di `background.js`, lalu hentikan intervalnya begitu `activeTask === null`.
  - Ini memastikan pada Android (di mana tab dashboard `localhost` bisa di-pause oleh browser ketika tab Opsi B aktif di depan), `background.js` tetap tahu bila tugas di-timeout atau berhenti dari server.

- **Verifikasi CP3:**
  - Pindah dari Iframe (Opsi A) ke Popup/Tab (Opsi B): pastikan iframe di dashboard langsung `about:blank`.
  - Tutup popup/tab Opsi B secara manual $\rightarrow$ tugas tidak ter-skip, tombol **Popup** bisa membuka kembali tugas yang sama.
  - Selesaikan tugas di Opsi B $\rightarrow$ popup/tab langsung tertutup, fokus kembali ke dashboard (di Chrome Desktop maupun Vivaldi Android), lalu tugas baru muncul di Opsi A.

---

### Checkpoint 4 — Perbaiki Tata Letak Iframe Dashboard & Stabilitas Render UI (`webapp/public/index.html`, `webapp/public/app.js`, `webapp/public/app.css`, `extension/widget.css`)
**Target:** Area captcha Opsi A lega untuk challenge 3×3/4×4 di Desktop maupun Vivaldi Android, tidak ada kotak kosong `#captchaArea`, dan DOM tidak bergeser tiap 400 ms.

- [ ] **4.1. Sembunyikan `#promptWrap`, `#captchaArea`, dan `#answerRow` Saat `#extPanel` Aktif (`webapp/public/app.js:160-214`):**
  - Di `render()`, ketika `isExtMode && s.ext`:
    - Sembunyikan `$('promptWrap').hidden = true;`
    - Sembunyikan `$('captchaArea').hidden = true;` (atau sembunyikan `#captchaArea` saat `isExtMode` aktif, tampilkan `#emptyState` hanya ketika `!s.ext`)
    - Pastikan `$('captchaImg').hidden = true;` selalu benar ketika tidak ada gambar tile dari mode headless/CLI (`!(cur && cur.grid)` atau `isExtMode`).
  - **Hasil:** Tidak ada kotak abu-abu kosong 220px + `<img alt="captcha">` rusak di bawah iframe!

- [ ] **4.2. Sesuaikan Tinggi `#extFrame` & Padding `widget.css` agar Challenge Tidak Terpotong:**
  - Di `webapp/public/index.html:48` / `app.css`:
    - Naikkan tinggi `#extFrame` dari `540px` menjadi `min(640px, 76vh)` (atau `620px` dengan `min-height: 580px`), sehingga popup challenge gambar Google (yang butuh ~580px di bawah checkbox) muat penuh **tanpa scrollbar dalam iframe** yang bisa membuat jari salah ketuk ke tombol Audio.
  - Di `extension/widget.css`:
    - Perkecil `margin` atas `.ct-card` saat berada di dalam iframe (mis. `margin: 4px auto; padding: 12px 12px 10px;`) agar checkbox reCAPTCHA berada lebih dekat ke atas frame, menyisakan ruang maksimal di bawah untuk grid gambar challenge Google!

- [ ] **4.3. Hentikan Mutasi DOM Tidak Perlu di `renderExt()` & `render()` (`webapp/public/app.js`):**
  - Di `render()`, perbaiki baris 138–139 (`if (isExtMode) mirror.hidden = true;` yang tertimpa baris berikutnya — cukup jadikan `mirror.hidden = isExtMode || !live;`).
  - Di `renderExt()`: hanya perbarui `textContent` / `className` / `hidden` jika nilainya benar-benar berubah, agar browser mobile tidak melakukan *layout recalculation* setiap 400 ms saat Anda sedang mengetuk tile captcha di dalam iframe.

- **Verifikasi CP4:**
  - Uji tampilan di Vivaldi Android (mode portrait) dan Chrome Desktop: kotak verifikasi tampil pas di layar, tidak ada kotak `#captchaArea` kosong di bawah, grid challenge gambar + tombol Verify terlihat penuh tanpa terpotong tombol Audio di bawahnya.

---

### Checkpoint 5 — Jaga Kebersihan IP, Path Asli, & Preferensi Opsi A / Opsi B (`webapp/session.js`, `extension/content_isolated.js`, `webapp/public/`)
**Target:** Mencegah IP yang masih bersih ikut ter-flag saat uji coba dan memudahkan beralih ke Opsi B bila diperlukan.

- [ ] **5.1. Pertahankan Path Asli `page_url` di `webapp/session.js:479`:**
  - Di `_solveExt(c, info)`, jangan timpa `pathname` menjadi `/`:
    ```js
    const targetUrlObj = new URL(c.page_url);
    targetUrlObj.searchParams.set('__ct_ext', '1');
    targetUrlObj.searchParams.set('task', taskId);
    const targetUrl = targetUrlObj.toString();
    ```
  - Pastikan pula di `extension/content_isolated.js` pengecekan URL menggunakan `new URLSearchParams(location.search).get('__ct_ext') === '1'` dan `manifest.json` tetap mencocokkan `*__ct_ext=1*`.

- [ ] **5.2. Pastikan Standards Mode (`<!doctype html>`) & Hindari Spam Request ke Google:**
  - Di `extension/content_isolated.js`: saat mengosongkan/mengisi dokumen di `document_start`, pastikan struktur HTML memiliki `<!doctype html>` (`document.compatMode === 'CSS1Compat'`).
  - Pastikan tidak ada auto-reload berulang dalam waktu singkat saat terjadi error (`api.js` hanya dimuat **1 kali** per tugas; fallback `recaptcha.net` hanya jika `google.com` benar-benar gagal network).
  - Gunakan **IP yang sudah terkonfirmasi bersih** (atau jeda cooldown cukup lama pada IP lama) saat menguji ulang setelah Checkpoint 1–6 selesai agar tidak melakukan pengujian berulang di IP yang sudah ditandai Google.

- [ ] **5.3. Tambah Pengaturan `preferPopup` (Opsi A vs Opsi B) di Dashboard Settings:**
  - Di `lib/settings.js`, `lib/localmode.js`, `webapp/session.js`, dan `webapp/public/index.html` + `app.js`:
    - Tambahkan opsi **"Default Popup (Opsi B)"** (tetap jadikan **Opsi A: Iframe** sebagai default awal sesuai preferensi Anda), agar bila pada suatu domain/jaringan tertentu nested iframe terasa lebih berat atau sensitif di IP Anda, Anda bisa langsung pindah ke **Opsi B** (top-level `target-host`, cookie Google terbawa utuh) tanpa repot klik pindah per tugas.

---

### Checkpoint 6 — Perbaikan Eksekusi `reCAPTCHA v3` & `v3-enterprise` Tanpa Headless (`extension/background.js`, `extension/widget_main.js`, `webapp/session.js`, `webapp/public/app.js`)
**Target:** Tugas `v3` & `v3-enterprise` benar-benar memuat `targetUrl`, mengeksekusi `grecaptcha.execute()`, dan menyetor token sampai `solved` tanpa Chrome headless.

- [ ] **6.1. Jalankan Tugas `v3` Lewat Background Tab di `extension/background.js` (Paling Stabil & Tanpa Mengganggu Layar):**
  - Di `background.js` (`applyTask(task)`):
    - Jika `task.isV3 === true`: buka **tab latar belakang non-aktif** lewat:
      ```js
      const tab = await chrome.tabs.create({ url: task.targetUrl, active: false });
      openedTabId = tab.id;
      ```
      *(Keunggulan `active: false`: fokus tab dashboard Anda tidak berpindah, **dan** halaman `v3` tetap berjalan pada top-level origin `target-host` dengan cookie Google penuh sehingga skor `v3` lebih tinggi daripada di dalam iframe tersembunyi.)*
    - Pastikan `content_isolated.js` tidak menganggap tab background `v3` sebagai `iframe`, dan tetap kirim event `READY` / `TOKEN` / `ERROR` ke `background.js`.
    - Begitu `TOKEN` diterima (atau `skip` / `activeTask === null` / timeout), `closeOptionB()` langsung menutup tab background tersebut dengan `chrome.tabs.remove(openedTabId)` **tanpa** mengganggu fokus tab aktif pengguna.
  - **Cadangan bila `chrome.tabs.create({ active: false })` dibatasi di perangkat tertentu:** Di `webapp/public/app.js`, Anda juga dapat menyediakan fallback memuat `#extFrame` berukuran `1x1px` (`opacity: 0; position: absolute; pointer-events: none` — **jangan** pakai `display: none` / `[hidden]`) hanya jika backend meminta mode iframe untuk `v3`.

- [ ] **6.2. Perbaiki Namespace `grecaptcha.enterprise` & Eksekusi `v3` di `extension/widget_main.js`:**
  - Buat helper pemilih API Google di `widget_main.js`:
    ```js
    function gcApi(t) {
      if (t && t.enterprise && typeof grecaptcha !== 'undefined' && grecaptcha.enterprise) {
        return grecaptcha.enterprise;
      }
      return grecaptcha;
    }
    ```
  - Gunakan `gcApi(task)` pada **semua** pemanggilan `.ready(...)`, `.execute(...)`, dan `.render(...)` (baik untuk `v3`, `v3-enterprise`, maupun `v2-enterprise`)!
  - Di blok `if (task.isV3)` (`widget_main.js:72-95`):
    - Pastikan `whenReady()` menunggu sampai `gcApi(task)` dan `.execute` benar-benar tersedia (terutama pada `enterprise.js` di mana `grecaptcha.enterprise` bisa siap sedikit sesudah `grecaptcha` didefinisikan).
    - Panggil `api.execute(task.siteKey, task.action ? { action: task.action } : undefined)`.
    - Kirim `{ type: 'READY' }` saat `api.ready` berjalan (karena `v3` tidak memakai iframe `#ct-widget` dengan `height > 20`).
    - Jika `execute` berhasil $\rightarrow$ kirim `TOKEN` (`tokenSent = true`).

- [ ] **6.3. Teruskan Field `action` & `v3_score` dari Server CT (`webapp/session.js`, `worker.js`):**
  - Di `webapp/session.js:_solveExt()` (baris 485):
    - Isi `action: c.action || c.v3_action || ''` (jangan hardcoded `''`).
    - Catat juga metadata `v3_score` bila tersedia di `c`.
  - Di `worker.js:108`:
    - Periksa apakah `v3-enterprise` juga perlu menyertakan `v3_score` (ubah atau pastikan `if ((captcha.type === 'v3' || captcha.type === 'v3-enterprise') && captcha.v3_score !== undefined) body.v3_score = captcha.v3_score;`).
  - *(Opsional bila mode `--proxy` lama tetap disimpan:)* di `captcha.js:107-120` untuk `mode === 'v3'`, pastikan `grecaptcha.execute()` benar-benar dipanggil jika `size === 'invisible'`.

- **Verifikasi CP6:**
  - Setel filter UI (atau tunggu tugas `v3` / `v3-enterprise`): cek di `chrome://extensions` service worker console & DevTools tab background bahwa `targetUrl` benar-benar terbuka di background tab (`active: false`), `api.js`/`enterprise.js` memuat & mengeksekusi `grecaptcha.execute()`, token terkirim ke `POST /api/ext/token`, tab background tertutup otomatis, dan statistik **solved** di dashboard bertambah!

---

### Checkpoint 7 — Pengujian Siklus Penuh (Pada IP Bersih), Error Handling Submit, & Rebuild Binary
**Target:** Seluruh bug (Masalah A, B, D, dan lifecycle) terverifikasi teratasi pada IP yang tidak ter-flag Google, serta hasil build sinkron.

- [ ] **7.1. Tangani Feedback Gagal Submit di `webapp/session.js` & `app.js`:**
  - Di `webapp/session.js:_solveExt`, bila `_submit(c, cmd.token)` mengembalikan `ok === false`, `this.lastError` sudah terisi (`submit gagal (HTTP ...)`). Pastikan `app.js` menampilkan notifikasi singkat (`toast(s.lastError)`) ketika `s.lastError` baru muncul agar user tahu bila server CT menolak token.
- [ ] **7.2. Uji Lengkap Lintas Perangkat (Chrome Desktop & Vivaldi Android pada IP Bersih):**
  1. `Start` $\rightarrow$ tugas `v2` muncul di Opsi A (`<iframe>`) $\rightarrow$ selesaikan $\rightarrow$ otomatis masuk ke `Menunggu tugas` $\rightarrow$ tugas baru muncul.
  2. Klik **Popup (Opsi B)** saat tugas aktif $\rightarrow$ buka juga 1–2 tab lain $\rightarrow$ pastikan dashboard tetap menunggu tugas yang sama, lalu selesaikan di popup/tab $\rightarrow$ popup/tab tutup otomatis, fokus kembali ke dashboard, tugas ter-submit, lanjut tugas baru.
  3. Klik **Muat ulang** di Opsi A $\rightarrow$ iframe benar-benar me-reload widget.
  4. Klik **Lewati** (dari dalam widget maupun dari tombol dashboard) $\rightarrow$ tugas ter-skip bersih, DNR rules terhapus.
  5. Uji tugas `v3` / `v3-enterprise` $\rightarrow$ tab background terbuka otomatis tanpa mengambil fokus, token ter-submit (`solved` bertambah), tab tertutup bersih tanpa Chrome headless.
  6. Klik **Stop**, **Logout**, dan **Quit** $\rightarrow$ proses bersih tanpa zombie/orphan.
- [ ] **7.3. Build Ulang Binary `arm64` & Install Lokal:**
  ```bash
  cd /root/workspace/Android/ct-projects/ct-cli
  node build.js
  ./dist/ctsolver install --from ./dist/ctsolver
  ```
  - Pastikan folder `extension/` juga di-reload di `chrome://extensions` dan `vivaldi://extensions` setelah Anda selesai mengubah file di `extension/`.
