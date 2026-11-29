# ctsolver

CLI untuk CAPTCHATypers worker — replika request `ct-droid.apk` v1.4.6, dapat
dibangun menjadi **satu binary** tanpa dependensi (tanpa Node/Python di mesin
target).

## Binari

```bash
node build.js                 # hasil: dist/ctsolver
./dist/ctsolver --version
```

Build memakai Node SEA. Karena injeksi dilakukan ke binary Node host, **build
harus dijalankan di arsitektur target** (amd64 di VPS, arm64 di mesin ARM).
Untuk arm64: jalankan `node build.js` pada mesin arm64 (atau Node arm64).

## Perintah

```bash
ctsolver --version | -v
ctsolver --help    | -h
ctsolver start               # mode kerja berkelanjutan (seperti tombol Start APK)
ctsolver start --local [p]   # UI web + verifikasi 1:1 di browser Anda
ctsolver login               # simpan sesi
ctsolver logout
ctsolver status
ctsolver probe               # cek semua endpoint
ctsolver types               # daftar tipe captcha
ctsolver setting [...]
ctsolver account [...]       # kelola akun worker/admin
ctsolver task [n]            # kerjakan n captcha lalu keluar
ctsolver browser start|stop|status
ctsolver doctor              # periksa lingkungan
ctsolver proxy [status|guide] # cara menyetel proxy verifikasi di browser
```

### ctsolver start --local

Mode web dengan tampilan **1:1 seperti aplikasi Android**: widget reCAPTCHA
asli dirender di browser Anda pada origin `page_url` yang sah (setara WebView
`baseUrl` di APK), sehingga checkbox, tile, serta tombol Next/Verify semuanya
asli dan bisa diklik langsung — tanpa screenshot dan tanpa screencast.

Cara kerjanya:

1. `ctsolver` menjalankan proxy HTTP lokal pada port tetap (`8899`).
2. Proxy menyajikan halaman verifikasi untuk `page_url` **tepat pada origin
   aslinya** (mis. `http://contoh.com`), lalu meneruskan permintaan lain
   apa adanya. HTTPS diteruskan sebagai tunnel murni.
3. Anda mengatur proxy browser **sekali saja**:

   - Proxy HTTP: `127.0.0.1:8899`, atau
   - PAC: `http://127.0.0.1:8899/proxy.pac` (HTTPS otomatis langsung).

4. Buka tugas dari UI web; halaman verifikasi terbuka di tab baru. Selesaikan
   verifikasi di sana — token dikirim balik otomatis ke solver.

Halaman verifikasi menampilkan panel + widget reCAPTCHA **asli** pada origin
`page_url` (first-party), persis model WebView APK. Widget **tidak** ditanam
di halaman `localhost`: browser memblokir inisialisasi reCAPTCHA di iframe
pihak ketiga (sudah diuji — `api.js` termuat tetapi `grecaptcha` tidak pernah
siap). Karena itu tersedia dua tombol:

- **Buka Verifikasi** — buka tab baru pada origin asli.
- **Tab ini** — tampilkan captcha di tab yang sama (ada tautan kembali ke panel).

Bila aset Google lambat, halaman otomatis beralih ke domain resmi alternatif
`www.recaptcha.net` setelah 8 detik.

UI memeriksa sendiri apakah proxy benar-benar aktif: bila belum, muncul
peringatan berisi alamat proxy, panduan langkah demi langkah yang terbuka
otomatis, dan tombol **Cek ulang**. Selama tugas berjalan, area captcha
menampilkan cermin status: halaman dibuka → widget siap → token diterima. Setelan proxy dilakukan di browser/OS
(Android: setelan Wi-Fi, atau Firefox `about:config`), bukan di halaman web —
JavaScript halaman tidak diizinkan mengubah proxy browser.

Jalankan `ctsolver proxy guide` untuk panduan yang sama di terminal. Status berubah menjadi
"Halaman verifikasi sudah dimuat" ketika browser berhasil membuka halaman.

Tanpa port 80, tanpa `/etc/hosts`, tanpa root.

### Logging (mode web)

`ctsolver start --local` menulis log ke terminal **dan** ke berkas harian:

```
~/.ctsolver/logs/ctsolver-YYYY-MM-DD.log
```

Kategori: `boot`, `task`, `ext`, `prio`, `ui`. Yang dicatat antara lain:

- prioritas yang dikirim ke server beserta HTTP status,
- setiap tugas diterima (tipe, host, siteKey sebagian, prioritas aktif),
- pembuatan tugas ekstensi (taskId, mode, forceIframe),
- widget siap, token diterima, hasil submit (HTTP + potongan body),
- error dari ekstensi, transisi mode, timeout,
- denyut "menunggu tugas" tiap 30 detik **beserta isi respons server**
  (mis. `{"respon":"{}"}` = server tidak memberi tugas),
- kejadian di dashboard: tugas tampil, iframe LOADED, iframe menampilkan
  tugas lama, reload paksa, watchdog, tombol stop-after.

### Priority (sama seperti APK)

APK ct-droid punya pemilih **Priority** 0%–100% (langkah 5%) dengan keterangan
*"(Pays less but captchas are assigned faster)"*. Nilainya disimpan di server
lewat `POST /ct/priority` dengan body `{ action: "SAVETEXT", uid, priority }`
— bukan bagian dari `captcha/new`.

`ctsolver` memakai kontrak yang sama:

- Setting: `priority` (default `0`), bisa diubah di Settings web UI atau
  `ctsolver setting set priority 10`.
- Dikirim ke server saat sesi dimulai dan setiap kali diubah dari UI.
- Perintah runtime `priority <n>` tetap tersedia di mode terminal.

### Dukungan hCaptcha

Tugas `hcaptcha` / `hcaptcha-invisible` dirender oleh `js.hcaptcha.com` di
ekstensi (bukan reCAPTCHA). Token dikirim sebagai
`response___respkey___:<respkey>` dan dipecah oleh server menjadi field
`response` + `hcaptchaRespKey`, persis seperti aplikasi Android.

### Mode bersih (incognito) & diagnosa penolakan reCAPTCHA

Uji lapangan menunjukkan penolakan reCAPTCHA ("sending automated queries" atau
challenge yang tak kunjung selesai) **bukan** karena IP atau user-agent: pada
perangkat dan IP yang sama, jendela privat Vivaldi dan Kiwi Browser berhasil,
sedangkan profil normal Vivaldi gagal. Artinya keadaan profil (cookie Google,
tracker/ad blocker bawaan) yang menentukan.

Karena itu dashboard menyediakan tombol **Bersih**:

- Membuka verifikasi di **jendela Incognito** dengan storage terpisah.
- Syarat: `chrome://extensions` → Details ekstensi → **Allow in Incognito**.
- Bila `api.js` diblokir (google.com dan recaptcha.net gagal dimuat), ekstensi
  melaporkan `script-blocked` dan dashboard menyarankan memeriksa Shield /
  tracker blocker untuk domain Google.

Tombol **Popup** tetap membuka jendela/tab biasa (Opsi B) pada profil saat ini.

### ctsolver start

Meniru tombol Start di aplikasi:

1. Minta captcha; bila belum ada, **retry tiap 3000 ms**.
2. Selama menunggu, tampil **elapsed time beranimasi** (warna berputar) —
   penanda aplikasi masih hidup.
3. Tugas datang → indikator berhenti → captcha ditampilkan.
4. Checkbox **diklik otomatis**, lalu pertanyaan + grid muncul:
   - ketik nomor kotak (`1 3 5`)
   - `0` → klik ulang checkbox (bila auto-click gagal)
   - `r` → reload gambar captcha
   - `s` → skip tugas ini
5. Setelah tugas selesai, elapsed time **mulai lagi dari 00:00**.

### Slash command (saat `start` berjalan)

Ketik `/` → daftar saran muncul. Tab melengkapi perintah.

| Perintah | Fungsi |
|---|---|
| `/setting` | lihat semua pengaturan |
| `/priority <n>` | ubah prioritas tugas |
| `/type <tipe\|auto>` | pilih tipe captcha yang dikerjakan |
| `/types` | daftar tipe yang didukung |
| `/skip` | lewati captcha yang sedang tampil |
| `/reload` | minta gambar baru |
| `/stop` | berhenti mengerjakan (tetap di aplikasi) |
| `/resume` | lanjut mengerjakan |
| `/stats` | statistik sesi |
| `/help` | bantuan |
| `/exit`, `/quit` | keluar |

Saat pengguna mengetik, task otomatis **pause**; setelah perintah selesai,
task lanjut sendiri (seperti aplikasi Android).

## Install / uninstall

```bash
ctsolver install                 # root -> /usr/local/bin, non-root -> ~/.local/bin
ctsolver install --bin /opt/bin/ctsolver
ctsolver install --from ./dist/ctsolver
ctsolver install status          # info instalasi + path (--json)
ctsolver uninstall               # minta konfirmasi (y/N, default No)
ctsolver uninstall --yes         # tanpa konfirmasi
ctsolver uninstall --keep-config # hapus binary, simpan konfigurasi
ctsolver uninstall --dry-run     # lihat saja
```

Perilaku penting:

- Semua path mengikuti user aktif (`os.homedir()`), bukan `/root` tetap.
  Override direktori data dengan `CTSOLVER_HOME`.
- `install` menampilkan **pemilik** (mis. `root (root)`), sehingga jelas
  siapa yang memasang dan siapa yang boleh menghapus.
- Aman untuk **self-install**: binary yang sedang berjalan tidak menimpa
  dirinya secara destruktif (salin ke file sementara lalu `rename` atomik;
  bila gagal, binary baru disiapkan sebagai `ctsolver.new`).
- `uninstall` **menolak** menghapus:
  - binary yang sedang berjalan (beri tahu untuk mengulang setelah keluar)
  - berkas yang bukan ctsolver
  - instalasi milik user lain
- Kepemilikan diverifikasi dari sidecar `.ctsolver.owner.json` di samping
  binary dan `~/.ctsolver/install.json` — bukan hanya `stat()`, karena pada
  filesystem dengan uid-mapping (container/overlay) `stat()` bisa menyesatkan.

## Akun (fleksibel)

Tidak terikat satu nama environment variable. Urutan resolusi:

1. argumen eksplisit
2. `CTSOLVER_ACCOUNT=<nama>`
3. `CTSOLVER_ACCOUNT_<NAMA>_USERNAME` / `_PASSWORD`
4. `CTSOLVER_WORKER_USERNAME` / `CTSOLVER_WORKER_PASSWORD`
5. `CTSOLVER_ADMIN_USERNAME` / `CTSOLVER_ADMIN_PASSWORD`
6. `CT_WORKER<N>_USERNAME` / `_PASSWORD`, `CT_ADMIN_*`
7. `~/.ctsolver/accounts.json`

```bash
ctsolver account                         # daftar
ctsolver account show worker
ctsolver account add budi <user> <pass> --role worker
ctsolver account use budi                # akun default
```

Kata sandi **tidak pernah** ditampilkan; file akun dibuat `0600`.

## Pengaturan

```bash
ctsolver setting
ctsolver setting set idleMs 300000
ctsolver setting set browser /usr/local/bin/chrome-headless-shell
ctsolver setting get maxTokens
ctsolver setting reset
```

Kunci: `idleMs`, `maxTokens`, `rssLimitMb`, `cdpPort`, `browser`,
`maxRetries`, `retryDelayMs`, `account`.
Lokasi: `~/.ctsolver/config.json`.

## Tipe captcha

`ctsolver types` menampilkan semuanya. Strategi:

- **widget** — butuh interaksi (v2, v2-invisible, v2-enterprise, hcaptcha,
  geetest, funcaptcha, turnstile, capy, tiktok, BLS, grid)
- **token** — otomatis (v3, v3-enterprise)
- **proxy** — harus di halaman asli (cloudflare-challenge)

## Catatan teknis

- API 100% HTTP; browser hanya dipakai untuk widget captcha, karena token
  reCAPTCHA tidak bisa dibuat tanpa runtime JS (dibuktikan di
  `../analysis/REPORT-2.md`).
- `captcha/new` yang membalas `{}` berarti "belum ada tugas" — diulang tiap
  3000 ms tanpa pesan error, sama seperti APK.
- Browser **selalu ditutup** setelah `task`/`start` berakhir, termasuk pada
  SIGINT/SIGTERM, agar memori tidak terbebani.
- Render gambar memakai decoder PNG murni JS (`png.js`), jadi tidak butuh
  Python/Pillow.

## Struktur

```
ctsolver.js        entrypoint CLI
lib/commands.js    implementasi subcommand
lib/account.js     manajemen akun worker/admin
lib/settings.js    konfigurasi persisten
lib/repl.js        indikator elapsed + slash command
lib/input.js       hub input tunggal (REPL & captcha)
lib/ui.js          warna & tabel
appclient.js       signature APK (mn/ray/crown), HTTP, sesi
login.js           autentikasi
worker.js          endpoint worker-app
captcha.js         alur captcha (auto-click, prompt, grid)
captchatypes.js    pemetaan tipe captcha
browser.js         lifecycle browser
png.js, render.js  PNG decoder + renderer terminal
build.js           bundler + SEA
```
