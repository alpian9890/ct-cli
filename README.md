# ct-cli

Replika request `ct-droid.apk` v1.4.6 (CAPTCHATypers worker). Semua endpoint,
header, dan tanda tangan diambil dari `assets/index.android.bundle`.

## Status analisa (penting dibaca)

| Aspek | Status |
|---|---|
| Login worker | **berfungsi** (`authenticate.ashx` → `uid\|token`) |
| Semua endpoint worker-app | **berfungsi** (200) dengan signature 1:1 |
| Ambil captcha (`captcha/new`) | **berfungsi** (dapat `page_url`, `site_key`, `br`) |
| Skip captcha | **berfungsi** (`{"status":"ok"}`) |
| Token reCAPTCHA | **berhasil** (v2: klik checkbox → token 1.7–3.3 KB) |
| Kirim jawaban (`captcha/response`) | siap; butuh 1 tugas nyata untuk verifikasi penuh |

### Temuan penting: sitekey server = reCAPTCHA **v2 checkbox**

```
size=invisible -> captcha-load-error   (widget gagal)
size=normal    -> api-ready + token    (berhasil)
```

Jadi widget harus dirender `size: normal` dan user mengklik kotak
"I'm not a robot" (input `0`). Ini juga menjelaskan kenapa APK menampilkan
checkbox, bukan invisible. Untuk v3 (`is_v3`) tetap otomatis.

## Kenapa captcha butuh browser (bukan curl)

Sudah diuji HTTP-only (lihat `../analysis/REPORT-2.md`):

```
anchor  -> mengembalikan recaptcha-token (17xx char), TAPI
reload  -> ["rresp",null,null,null,null,null,2]     (butuh eksekusi JS)
payload -> HTTP 405
userverify -> ["uvresp",null,null,null,1]
```

`reload` adalah langkah yang menghasilkan token akhir; tanpa runtime JS ia
selalu `null`. Jadi reCAPTCHA **tidak bisa** diselesaikan dengan curl saja.
API ct-cli tetap 100% HTTP — browser dipakai **hanya** untuk widget captcha.

## Lifecycle browser (berbasis pengukuran)

`logs/lifecycle.txt`:

| Metrik | Nilai |
|---|---|
| Cold start → CDP siap | 1.6–2.0 s |
| Ambil token (warm) | 3.0–5.0 s |
| RSS standby | ~400 MB (6 proses) |
| RSS setelah 15 load | 509 → 593 MB (+16.5%) |

Keputusan:

- **standby**, bukan buka-tutup (hemat ~1.7 s tiap tugas)
- **recycle** setelah 40 token atau RSS > 750 MB
- **idle-reap** 10 menit → bebaskan ~400 MB
- proses browser **detached**; CLI tidak pernah menggantung
- state di `.browser-state.json` supaya standby lintas-invokasi

Override lewat env: `CT_BROWSER_MAX_TOKENS`, `CT_BROWSER_RSS_LIMIT_MB`,
`CT_BROWSER_IDLE_MS`, `CT_CDP_PORT`, `CT_CHROME`.

## Pemakaian

```bash
cd ct-cli
export CT_WORKER1_USERNAME=... CT_WORKER1_PASSWORD=...

node main.js login          # simpan sesi ke cookies.json
node main.js status         # sesi + status browser
node main.js probe          # cek semua endpoint (tanpa captcha)
node main.js settings       # skips / misc dari server
node main.js task 5         # kerjakan 5 captcha (manual, lihat bawah)
node main.js browser start|stop|status
node main.js logout
```

Sesi disimpan di `cookies.json` dan dipakai ulang selama < 12 jam, jadi tidak
perlu login berulang.

## Cara mengerjakan captcha (manual)

`node main.js task 1` akan:

1. `captcha/new` → dapat `page_url`, `site_key`, `br`
2. buka widget di browser (origin = `page_url`, seperti WebView APK)
3. bila muncul tantangan gambar, screenshot ditampilkan di terminal
4. Anda memasukkan nomor kotak:

```
[1]  [2]  [3]
[4]  [5]  [6]
[7]  [8]  [9]

> 1 3 5      # pilih kotak 1, 3, 5
> 0          # kotak sudah otomatis terpilih / tidak perlu klik
> s          # skip captcha ini
```

5. token dikirim ke `captcha/response` dengan `crown` + `mn` + `ray` asli
6. bila server minta retry, gambar terbaru ditampilkan lagi

Untuk **reCAPTCHA v3**: tidak ada klik; token otomatis. Bila server meminta
klik kotak, gunakan `0` atau nomor kotak sesuai instruksi.

**Captcha yang tidak bisa diselesaikan akan di-skip** lewat endpoint resmi
(`captcha/skip`) agar tidak terkena timeout/sanksi.

## Struktur

| File | Isi |
|---|---|
| `main.js` | entrypoint / dispatch perintah |
| `login.js` | autentikasi + sesi |
| `worker.js` | semua endpoint worker-app + signature |
| `captcha.js` | render terminal + alur solver manual |
| `appclient.js` | `mn`, `ray`, `crown`, HTTP, session store |
| `browser.js` | lifecycle browser (standby/recycle/idle-reap) |
| `render-image.py` | render gambar → blok ANSI bernomor |
| `cookies.json` | sesi login |
| `feasibility.js`, `token-test.js`, `lifecycle-bench.js`, `mem-bench.js` | alat uji |

## Batasan yang jujur

- **Origin binding**: reCAPTCHA mengikat token ke origin halaman. ct-cli
  memaksa origin = `page_url` captcha lewat CDP `Fetch` interception.
  Untuk sebagian situs Google menolak dan mengembalikan
  `captcha-load-error`; dalam kasus itu captcha di-skip.
- Tampilan gambar di terminal tergantung dukungan ANSI truecolor
  (`render-image.py` fallback ke ASCII bila `--no-color`).
- Tidak ada otomatisasi captcha: keputusan klik sepenuhnya dari Anda.
