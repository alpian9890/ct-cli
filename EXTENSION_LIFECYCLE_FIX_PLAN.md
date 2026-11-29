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

### Masalah C — Muncul *"Your computer or network may be sending automated queries"* Sebelum Memilih Gambar
*(Koreksi penting: karena gejala ini **sudah muncul bahkan sebelum mode ekstensi ditambahkan** — termasuk di mode proxy lama yang memakai tab top-level tanpa iframe — maka **iframe `localhost` BUKAN akar penyebab utamanya**.)*

Pesan *"Your computer or network may be sending automated queries"* berasal dari **Google reCAPTCHA BotGuard** di level **reputasi IP / profil browser / riwayat headless** sebelum interaksi gambar dimulai:

1. **Pencemaran Reputasi IP oleh Chrome Headless Sebelumnya (`browser.js` + `captcha.js` + `localmode.js` lama):**
   - Sebelum mode ekstensi dibuat, `ctsolver start` (CLI) maupun `ctsolver start --local` menjalankan `chrome-headless-shell` (`--headless`, profil sementara di `browser.js:235` yang selalu dihapus, `--remote-debugging-port`, plus `autoClick` lewat CDP di `captcha.js`).
   - Saat Google mendeteksi eksekusi headless/CDP tersebut (mis. di tugas `v3` atau CLI `v2`), **IP publik yang dipakai langsung ditandai (flagged/throttled)** oleh Google.
   - Begitu IP sudah ditandai, membuka reCAPTCHA secara manual di browser biasa (baik mode proxy maupun mode ekstensi) tetap langsung terkena *"automated queries"* pada klik pertama.

2. **Faktor Jaringan / IP & Profil Browser:**
   - **IP Jaringan:** IP VPS/datacenter, VPN, proxy bersama, atau IP CGNAT operator seluler yang padat/pernah dipakai worker lain sering langsung mendapat blokir ini dari Google.
   - **Profil / Lingkungan Browser:** Profil kosong tanpa sesi Google, mode Incognito, atau ekstensi pemblokir tracker/cookie agresif memperburuk skor awal saat IP sedang sensitif.

3. **Faktor Sekunder di Kode `ct-cli` (Memperberat bila IP Sudah Sensitif):**
   - **Mode proxy lama (`lib/liveproxy.js:383`) selalu memaksa `http://`** (bukan `https://`) sehingga halaman verifikasi tidak berjalan di *Secure Context*.
   - **Spam request akibat bug Masalah A & B:** Auto-skip cepat (`navigation-error`) + potensi double-render `api.js` menembak Google berulang dalam waktu singkat.
   - **Nested iframe `localhost` (khusus Opsi A):** Walau bukan penyebab awal masalah, *Third-Party Storage Partitioning* di iframe `localhost` dapat mengurangi kepercayaan cookie Google jika dibandingkan tab top-level (Opsi B).

---

### Masalah Lifecycle Tambahan yang Perlu Sekalian Dirapikan

- **Tidak ada listener penutupan manual Opsi B (`chrome.tabs.onRemoved` / `chrome.windows.onRemoved`):** Jika user menutup popup/tab Opsi B secara manual, `background.js` dan dashboard tidak menyadarinya.
- **Konflik `CT_EXT_TASK_UPDATE` vs Tab Tersembunyi (Vivaldi Android):** Saat berpindah ke tab Opsi B di Android, tab dashboard berada di latar belakang; sinkronisasi tugas baru harus selalu dikendalikan oleh `background.js` + `GET /api/ext/task` supaya popup/tab tidak bergantung penuh pada timer tab dashboard yang bisa di-throttle OS Android.
- **Belum ada pengaturan / preferensi default mode di UI (Opsi A Iframe vs Opsi B Popup/Tab):** Jika suatu sitekey atau jaringan terus diblokir Google saat di dalam nested iframe (karena Third-Party Storage Partitioning), user sebaiknya bisa melihat status jelas dan menjadikan **Opsi B (Top-Level Popup/Tab)** sebagai mode pilihan di `Settings` atau auto-fallback mulus.

---

## 2. Rencana Checkpoint Perbaikan

Kerjakan berurutan dari **Checkpoint 1** sampai **Checkpoint 6**.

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

### Checkpoint 5 — Mitigasi *"Automated Queries"* & Mode Preferensi Opsi A / Opsi B (`webapp/session.js`, `extension/content_isolated.js`, `webapp/public/`)
**Target:** Mengurangi pemicu BotGuard Google di level kode & memudahkan perpindahan ke Opsi B (top-level origin tanpa cookie partitioning) bila Opsi A dibatasi Google.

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
  - Di `extension/content_isolated.js`: saat mengosongkan/mengisi dokumen di `document_start`, pastikan `document.doctype` / struktur HTML valid (gunakan `document.open(); document.write('<!doctype html>...'); document.close();` atau pastikan `<!doctype html>` ada saat dokumen dibentuk sehingga `document.compatMode === 'CSS1Compat'`).
  - Pastikan tidak ada auto-reload berulang dalam waktu singkat saat terjadi error (`api.js` hanya dimuat **1 kali** per tugas; fallback `recaptcha.net` hanya jika `google.com` benar-benar gagal network).
  - Setelah memperbaiki **Checkpoint 1** (menghilangkan auto-skip liar), hentikan server beberapa menit jika IP Anda baru saja terkena rate-limit sementara akibat pengujian sebelumnya.

- [ ] **5.3. Tambah Pengaturan `preferPopup` (atau Auto-Ingat Mode Opsi B) di Dashboard Settings:**
  - Di `lib/settings.js`, `lib/localmode.js`, `webapp/session.js`, dan `webapp/public/index.html` + `app.js`:
    - Tambahkan opsi **"Default Popup (Opsi B)"** (atau pilihan `Opsi A: Iframe (utama)` vs `Opsi B: Popup/Tab`) agar bila suatu hari Google memperketat blokir iframe (`localhost` ancestor / cookie partitioning) dan memunculkan *"automated queries"* di Opsi A, Anda bisa langsung memakai **Opsi B** (top-level `target-host`, cookie Google terbawa penuh) untuk sementara maupun per sesi tanpa repot mengklik tombol pindah di setiap tugas.
  - Tetap jadikan **Opsi A (Iframe)** sebagai default awal sesuai preferensi Anda.

- [ ] **5.4. Uji Kontrol *"Automated Queries"* (Membedakan Masalah IP/Jaringan vs Kode `ct-cli`):**
  - Sebelum menyalahkan iframe atau ekstensi, jalankan **3 uji kontrol berurutan**:
    1. **Uji Kontrol Demo Resmi Google:** Buka `https://www.google.com/recaptcha/api2/demo` langsung di browser & jaringan yang sama (tanpa lewat `ctsolver`).
       - Jika di demo resmi Google itu saja langsung muncul *"automated queries"* $\rightarrow$ **100% penyebabnya adalah reputasi IP/jaringan** (atau IP tersebut sempat ter-flag karena pemakaian `chrome-headless-shell` sebelumnya / CGNAT / VPN / VPS) atau profil browser tanpa cookie Google — **bukan** bug ekstensi/iframe. Ganti IP/jaringan (mis. mode pesawat/hotspot) atau tunggu cooldown IP tanpa menjalankan Chrome headless lagi.
    2. **Uji Opsi A (Iframe) vs Opsi B (Top-level Popup/Tab):** Jika demo resmi Google lancar, uji tugas `ctsolver` di Opsi A lalu di Opsi B pada profil browser yang sama (sudah login akun Google).
       - Jika **Opsi B lancar** tetapi **Opsi A memunculkan "automated queries"** $\rightarrow$ gunakan pengaturan **Opsi B** di 5.3 karena Google membatasi nested iframe `localhost` pada domain tersebut.
    3. **Pastikan `chrome-headless-shell` tidak lagi dipakai:** Dengan mode ekstensi aktif (`solveMode === 'ext'`), `warmChrome()` dan `_solveHeadless()` sudah tidak pernah dijalankan, sehingga IP Anda tidak akan tercemar lagi oleh Chrome headless di latar belakang.

---

### Checkpoint 6 — Pengujian Siklus Penuh, Error Handling Submit, & Rebuild Binary
**Target:** Seluruh siklus `Start -> Wait -> Solve (Opsi A / Opsi B / v3) -> Submit -> Wait -> Stop/Quit` berjalan mulus dan hasil build sinkron.

- [ ] **6.1. Tangani Feedback Gagal Submit di `webapp/session.js` & `app.js`:**
  - Di `webapp/session.js:_solveExt`, bila `_submit(c, cmd.token)` mengembalikan `ok === false`, `this.lastError` sudah terisi (`submit gagal (HTTP ...)`). Pastikan `app.js` menampilkan notifikasi singkat (`toast(s.lastError)`) ketika `s.lastError` baru muncul agar user tahu bila server CT menolak token.
- [ ] **6.2. Uji Lengkap Lintas Perangkat (Chrome Desktop & Vivaldi Android):**
  1. `Start` $\rightarrow$ tugas `v2` muncul di Opsi A (`<iframe>`) $\rightarrow$ selesaikan $\rightarrow$ otomatis masuk ke `Menunggu tugas` $\rightarrow$ tugas baru muncul.
  2. Klik **Popup (Opsi B)** saat tugas aktif $\rightarrow$ buka juga 1–2 tab lain $\rightarrow$ pastikan dashboard tetap menunggu tugas yang sama, lalu selesaikan di popup/tab $\rightarrow$ popup/tab tutup otomatis, fokus kembali ke dashboard, tugas ter-submit, lanjut tugas baru.
  3. Klik **Muat ulang** di Opsi A $\rightarrow$ iframe benar-benar me-reload widget.
  4. Klik **Lewati** (dari dalam widget maupun dari tombol dashboard) $\rightarrow$ tugas ter-skip bersih, DNR rules terhapus.
  5. Uji tugas `v3` / `v3-enterprise` $\rightarrow$ selesai otomatis tanpa Chrome headless.
  6. Klik **Stop**, **Logout**, dan **Quit** $\rightarrow$ proses bersih tanpa zombie/orphan.
- [ ] **6.3. Build Ulang Binary `arm64` & Install Lokal:**
  ```bash
  cd /root/workspace/Android/ct-projects/ct-cli
  node build.js
  ./dist/ctsolver install --from ./dist/ctsolver
  ```
  - Pastikan folder `extension/` juga di-reload di `chrome://extensions` dan `vivaldi://extensions` setelah Anda selesai mengubah file di `extension/`.
