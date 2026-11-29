# Rencana Perbaikan Masalah Stuck Loading Setelah Klik Checkbox reCAPTCHA v2

Dokumen ini berisi hasil analisis penyebab widget reCAPTCHA v2 mengalami *stuck loading* (ikon muat biru berputar terus) setelah checkbox diklik — berdasarkan screenshot [Screenshot_20261129-184217_Kiwi_Browser_(Dev).jpg](file:///tmp/ct-cli-screenshot/Screenshot_20261129-184217_Kiwi_Browser_(Dev).jpg) serta kode terbaru di `extension/`, `webapp/session.js`, dan `webapp/public/app.js` — beserta checkpoint perbaikannya untuk Anda kerjakan.

---

## 1. Hasil Analisa: Mengapa Klik Checkbox Stuck Loading (Berbeda dengan `recaptcha/api2/demo`)

### Temuan Utama #1 — Terlihat Langsung di Screenshot (`lowbudget.com`)
Pada bagian kiri bawah kotak widget di screenshot Anda, tertulis pesan resmi dari Google:

> **"This site is exceeding reCAPTCHA Enterprise free quota."**

Artinya:
- Sitekey milik situs target (`lowbudget.com`) adalah **reCAPTCHA Enterprise**, dan **kuota gratis bulanan pemilik situs tersebut sudah habis**.
- Ketika sitekey berstatus *exceeding free quota*, endpoint verifikasi Google (`/recaptcha/enterprise/reload`) sering membatasi, menolak memunculkan challenge gambar, atau membuat spinner berputar terus / gagal.
- Ini berasal dari sisi akun/kuota pemilik domain target (`lowbudget.com`), bukan bug kode lokal Anda — dan tidak terjadi di `https://www.google.com/recaptcha/api2/demo` karena halaman demo memakai sitekey demo resmi Google yang tidak terkena batas kuota Enterprise. Tugas dengan pesan kuota habis seperti ini sebaiknya langsung di-**Lewati**.

---

### Temuan Utama #2 — Mengapa Tugas v2 Lain Juga Terasa Berat / Stuck Dibanding `recaptcha/api2/demo`
Selain kasus kuota Enterprise habis, ada perbedaan teknis yang membuat widget di tugas CT jauh lebih sensitif / lambat dibanding halaman demo Google:

1. **First-Party vs Third-Party Cookie + Setelan Kiwi Browser Android:**
   - Di `https://www.google.com/recaptcha/api2/demo`, widget dimuat langsung di origin `www.google.com` (*first-party*), sehingga cookie akun Google Anda langsung dipakai penuh dan tingkat kesulitannya paling ringan.
   - Di tugas worker, widget dimuat di domain client (status **third-party** di `Tab baru`, dan **nested third-party** di `Iframe` di bawah `http://localhost`).
   - Pada browser Android seperti **Kiwi Browser** / **Vivaldi**, fitur bawaan **AdBlock / Privacy / Block Third-Party Cookies** atau *Storage Partitioning* sering memblokir/mengisolasi cookie Google maupun memblokir request `/recaptcha/.../clr` atau `/reload`, menyebabkan spinner terus berputar atau tantangan menjadi sangat sulit.

2. **Bug di `extension/background.js` — `RULE_BLOCK_SUBRESOURCES` Belum Mengecualikan `googleapis.com` (`background.js:97-115`):**
   - `api.js` / `enterprise.js` dijalankan oleh dokumen target, sehingga **initiator** request-nya adalah domain target (`lowbudget.com`).
   - `RULE_BLOCK_SUBRESOURCES` (`background.js:105-110`) saat ini hanya mengecualikan `google.com`, `gstatic.com`, `recaptcha.net`, `127.0.0.1`, dan `localhost`. Domain Google terkait lainnya seperti **`googleapis.com`** (`fonts.googleapis.com`, `content.googleapis.com`, `recaptcha.googleapis.com` — yang di `browser.js:38-42` ikut dikecualikan) serta `googleusercontent.com` / `ggpht.com` belum masuk daftar pengecualian sehingga berisiko ikut terblokir.

3. **Bug di `extension/background.js:364-376` — Beralih dari Tab Baru Kembali ke Iframe Menghapus DNR Rules Permanen:**
   - Saat Anda menekan tombol mode **Iframe** setelah sebelumnya membuka **Tab baru**, `CT_EXT_REQUEST_IFRAME` di `background.js:368-372` mengubah `activeTask.modePreference = 'iframe'` lalu memanggil **`await clearRules()`**!
   - Ketika `app.js` menyusul mengirim `CT_EXT_TASK_UPDATE`, fungsi `sameTask(activeTask, task)` (`background.js:218-222`) melihat `modePreference` sudah `'iframe'` sehingga menganggap tugas tidak berubah dan **tidak memanggil `installRules(task)` lagi**. Akibatnya iframe berjalan tanpa `RULE_HEADERS` (XFO/CSP kembali aktif).

4. **Dokumen Target Tanpa `<!DOCTYPE html>` (`extension/content_isolated.js:90-109`):**
   - Pengisian `document.documentElement.innerHTML = ...` di `document_start` tidak menjamin adanya `<!DOCTYPE html>`, sehingga halaman berisiko berada dalam **Quirks Mode (`document.compatMode === 'BackCompat'`)** yang bisa memengaruhi pengukuran viewport dan pemosisian popup challenge `bframe` Google.

5. **Belum Ada Deteksi "Stuck Spinner" di `extension/widget_main.js`:**
   - Saat verifikasi di dalam `anchor` macet (baik karena kuota Enterprise habis maupun jaringan/blocker), `widget_main.js` tidak memberi peringatan apa pun kepada pengguna sehingga spinner terlihat berputar tanpa batas sampai user menunggu terlalu lama.

---

## 2. Rencana Checkpoint Perbaikan

Kerjakan secara berurutan dari **Checkpoint 1** sampai **Checkpoint 5**.

---

### Checkpoint 1 — Perbaiki DNR Rules & Bug Switch Mode di `extension/background.js`
**Target:** Tidak ada aset pendukung Google yang terblokir oleh rule 102, dan berpindah dari **Tab baru** $\rightarrow$ **Iframe** tetap menjaga DNR rules aktif.

- [ ] **1.1. Lengkapi `excludedRequestDomains` di `RULE_BLOCK_SUBRESOURCES` (`extension/background.js:105-110`):**
  - Tambahkan domain pendukung Google berikut ke `excludedRequestDomains`:
    ```js
    excludedRequestDomains: [
      'google.com', 'www.google.com',
      'gstatic.com', 'www.gstatic.com',
      'recaptcha.net', 'www.recaptcha.net',
      'googleapis.com', 'fonts.googleapis.com',
      'content.googleapis.com', 'recaptcha.googleapis.com',
      'googleusercontent.com', 'ggpht.com',
      '127.0.0.1', 'localhost',
    ],
    ```
  - *(Sebagai catatan, di Chrome DNR `google.com` sudah mencakup subdomain `*.google.com`, namun `googleapis.com`, `googleusercontent.com`, dan `ggpht.com` adalah domain terpisah sehingga wajib ditulis eksplisit.)*

- [ ] **1.2. Perbaiki `CT_EXT_REQUEST_IFRAME` (`extension/background.js:364-376`):**
  - **Hapus** pemanggilan `await clearRules();` dari handler `CT_EXT_REQUEST_IFRAME`!
  - Alasannya: tugas belum selesai, hanya berpindah tampilan dari Opsi B ke Opsi A (`iframe`), sehingga `RULE_HEADERS` (`X-Frame-Options`/`CSP`) justru masih wajib terpasang.
  - Sebagai pengaman ekstra, panggil `await installRules(t);` di dalam `CT_EXT_REQUEST_IFRAME` untuk memastikan rules selalu aktif.

- **Verifikasi CP1:**
  - Buka tugas di **Iframe** $\rightarrow$ klik **Tab baru** $\rightarrow$ klik kembali **Iframe** $\rightarrow$ pastikan iframe tetap termuat normal dan tidak diblokir `X-Frame-Options` / `CSP`.

---

### Checkpoint 2 — Pastikan Dokumen Target Selalu Standards Mode (`<!DOCTYPE html>`) (`extension/content_isolated.js`)
**Target:** `document.compatMode === 'CSS1Compat'` pada halaman target, baik di Iframe maupun di Tab baru.

- [ ] **2.1. Sisipkan `<!DOCTYPE html>` secara eksplisit di `build(task)` (`extension/content_isolated.js:86-130`):**
  - Sebelum mengisi `document.documentElement.innerHTML`, pastikan `document.doctype` ada:
    ```js
    if (!document.doctype && document.implementation && document.implementation.createDocumentType) {
      try {
        const dt = document.implementation.createDocumentType('html', '', '');
        document.insertBefore(dt, document.documentElement);
      } catch { /* opsional */ }
    }
    ```
  - Cara alternatif yang juga bersih di `document_start`: gunakan `document.open('text/html', 'replace'); document.write('<!doctype html><html>...</html>'); document.close();` (lalu pasang event listener `#ct-skip`, `#ct-reload`, dan append `<script src="widget_main.js">` sesudahnya).
  - *Catatan:* Uji di DevTools Console halaman target bahwa `document.compatMode` bernilai `'CSS1Compat'` (bukan `'BackCompat'`).

---

### Checkpoint 3 — Deteksi Stuck Loading Setelah Klik Checkbox & Sinkronisasi Enterprise (`extension/widget_main.js`)
**Target:** User langsung mendapat peringatan jelas bila widget macet > 15–20 detik setelah diklik (mis. akibat kuota Enterprise habis seperti `lowbudget.com`), tanpa menginjeksi script apa pun ke dalam iframe `google.com`.

- [ ] **3.1. Tambah Pengawas Stuck Loading di `extension/widget_main.js`:**
  - **Penting:** Jangan menyuntikkan content script ke dalam `google.com/recaptcha/*` untuk membaca teks `"exceeding ... free quota"`, karena memodifikasi/mengakses DOM iframe Google bisa memicu proteksi BotGuard.
  - Sebagai gantinya, pantau dari halaman pembungkus (`widget_main.js`):
    1. Saat widget `v2` sudah `READY` (`anchor` iframe tampil), dengarkan event `window` `blur` (saat fokus berpindah ke dalam `anchor` iframe karena user mengklik checkbox!).
    2. Begitu terdeteksi fokus masuk ke iframe checkbox (`blur` pertama pada `window`), mulai timer pengawas **18 detik** (`stuckTimer`).
    3. Jika sebelum 18 detik:
       - Token diterima (`sendToken`) $\rightarrow$ batalkan `stuckTimer`.
       - Atau `bframe` challenge muncul terbuka (`document.querySelector('iframe[src*="/bframe"]')` memiliki `getBoundingClientRect().height > 100`) $\rightarrow$ batalkan `stuckTimer`.
    4. Jika **lewat 18 detik** `bframe` belum muncul terbuka dan token juga belum keluar:
       - Ubah teks `#ct-prompt` menjadi peringatan jelas:
         `"Verifikasi macet / terlalu lama (cek apakah kuota situs habis atau AdBlock memblokir Google). Tekan Muat ulang atau Lewati."`
       - Ubah indikator `#ct-dot` ke status peringatan/error dan beri sorotan visual pada tombol **Lewati** di `widget.css`.

- [ ] **3.2. Tangani Kemungkinan Ketidakcocokan `enterprise` (`api.js` vs `enterprise.js`) di `widget_main.js`:**
  - Beberapa payload dari server CT mungkin tidak menyertakan flag `is_enterprise` secara konsisten. Pastikan di `gcApi(t)`:
    - Jika `t.enterprise` `true`, prioritaskan `grecaptcha.enterprise`; jika hanya `grecaptcha.render` yang tersedia, gunakan fallback `grecaptcha`.
    - Bila `grecaptcha.enterprise` muncul meskipun `t.enterprise` `false`, tetap gunakan `grecaptcha.enterprise` bila `grecaptcha.render` tidak ada.

---

### Checkpoint 4 — Konfigurasi Kiwi Browser / Vivaldi Android & Penanganan Protokol `http://` (`webapp/session.js`, Setelan Browser)
**Target:** Menghilangkan penghambat dari setelan browser Android serta memastikan uji pada tugas non-quota berjalan cepat.

- [ ] **4.1. Periksa Setelan Kiwi Browser (Android) & Vivaldi Android:**
  1. **Matikan AdBlocker / Shield bawaan** di Kiwi Browser untuk situs target atau matikan sementara selama bekerja (AdBlock bawaan Kiwi sering memblokir `/recaptcha/api2/clr` dan `/reload` sehingga spinner macet terus!).
  2. **Izinkan Third-Party Cookies** untuk `google.com` dan `recaptcha.net` (di `Settings -> Site settings -> Third-party cookies`): jangan setel ke *Block all*, atau tambahkan pengecualian `[*.]google.com` dan `[*.]recaptcha.net` agar cookie sesi Google ikut terbawa saat klik checkbox.
  3. **Pastikan login akun Google aktif** di profil Kiwi/Chrome yang dipakai bekerja, atau uji bandingkan dengan tombol **Bersih** (Incognito dengan ekstensi diizinkan) bila profil utama sudah kotor.

- [ ] **4.2. Evaluasi `page_url` Protokol `http://` vs `https://` (`webapp/session.js:503-517`):**
  - Periksa di UI badge/URL tugas: jika server CT sering mengirim `c.page_url` dengan `http://` (non-HTTPS), browser modern memblokir cookie `SameSite=None; Secure` milik Google pada origin `http://` atau menganggapnya konteks tidak aman.
  - **Catatan hati-hati:** Jangan langsung mengubah `http://` ke `https://` untuk semua domain (karena beberapa domain hanya hidup di `http://` atau punya sertifikat rusak), namun Anda dapat mencatatnya di UI bila domain `http://` sering lambat/macet dan menambahkan tombol/opsi opsional **"Coba HTTPS"** saat reload bila diperlukan.

---

### Checkpoint 5 — Pengujian & Diagnostik Langsung via DevTools
**Target:** Memastikan tidak ada request terblokir saat klik checkbox pada tugas normal (non-quota).

- [ ] **5.1. Uji dengan DevTools Network (Kiwi / Chrome Desktop):**
  1. Jalankan `ctsolver start --local`, ambil 1 tugas reCAPTCHA v2 yang **tidak** menampilkan pesan *"exceeding reCAPTCHA Enterprise free quota"*.
  2. Buka DevTools $\rightarrow$ tab **Network** $\rightarrow$ klik checkbox **"I'm not a robot"**.
  3. Perhatikan request ke `www.google.com/recaptcha/.../reload` atau `/userverify`:
     - Jika ada request berstatus `(blocked:other)` atau `(blocked:adblocker)` $\rightarrow$ periksa Checkpoint 1 (`background.js`) atau matikan AdBlock browser (Checkpoint 4.1).
     - Jika `/reload` membalas HTTP 200 dengan cepat dan challenge grid tampil normal $\rightarrow$ masalah teratasi.
     - Jika widget menampilkan *"This site is exceeding reCAPTCHA Enterprise free quota"* seperti di screenshot `lowbudget.com` $\rightarrow$ langsung klik **Lewati** (memang masalah kuota pemilik domain).
- [ ] **5.2. Uji Switch Iframe ↔ Tab Baru ↔ Reload:**
  - Pastikan berpindah **Iframe $\rightarrow$ Tab baru $\rightarrow$ Iframe** tetap berfungsi mulus tanpa kehilangan DNR rules, dan peringatan stuck loading 18 detik muncul bila spinner berhenti terlalu lama.
- [ ] **5.3. Build Ulang Setelah Selesai Mengedit `webapp/` (jika ada perubahan di `webapp/` atau `lib/`):**
  ```bash
  cd /root/workspace/Android/ct-projects/ct-cli
  node build.js
  ./dist/ctsolver install --from ./dist/ctsolver
  ```
  - Jangan lupa klik **Reload** ekstensi di `chrome://extensions` / `kiwi://extensions` / `vivaldi://extensions` setiap kali selesai mengubah folder `extension/`.
