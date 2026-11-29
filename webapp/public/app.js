'use strict';
/* ==========================================================================
   ctsolver web UI client
   - polling state 400 ms
   - grid overhaul: klik kotak untuk memilih, lalu Submit
   - tombol Start/Stop, Settings, Logout, Quit
   ========================================================================== */

(() => {
  const $ = (id) => document.getElementById(id);

  let TOKEN = null;
  let state = null;
  let selected = new Set();
  let currentGridKey = '';
  let imgEl = $('captchaImg');
  let overlay = $('gridOverlay');
  let polling = null;
  let imageKind = '';   // 'grid' | 'widget' | ''
  let imgLoading = false;

  // ---------------------------------------------------------------- helpers
  /** Kirim catatan dari UI ke log server (terminal + berkas). */
  function clog(msg, data, level) {
    try {
      fetch('/api/log', {
        method: 'POST',
        headers: { 'x-ct-token': TOKEN, 'Content-Type': 'application/json' },
        body: JSON.stringify({ msg, data, level: level || 'info' }),
        keepalive: true,
      }).catch(() => {});
    } catch { /* opsional */ }
  }

  async function post(path, body) {
    return api(path, { method: 'POST', body: JSON.stringify(body || {}) });
  }

  async function api(path, opts = {}) {
    const sep = path.includes('?') ? '&' : '?';
    const res = await fetch(`${path}${sep}t=${encodeURIComponent(TOKEN)}`, {
      ...opts,
      headers: {
        'x-ct-token': TOKEN,
        ...(opts.body ? { 'Content-Type': 'application/json' } : {}),
        ...(opts.headers || {}),
      },
    });
    if (!res.ok) {
      let msg = `HTTP ${res.status}`;
      try { msg = (await res.json()).error || msg; } catch { /* abaikan */ }
      throw new Error(msg);
    }
    return res.json();
  }

  function toast(msg, ms = 2200) {
    const el = $('toast');
    el.textContent = msg;
    el.hidden = false;
    clearTimeout(toast._t);
    toast._t = setTimeout(() => { el.hidden = true; }, ms);
  }

  function fmtElapsed(ms) {
    const t = Math.max(0, Math.floor(ms / 1000));
    return `${String(Math.floor(t / 60)).padStart(2, '0')}:${String(t % 60).padStart(2, '0')}`;
  }

  const STATUS_LABEL = {
    idle: 'Login',
    waiting: 'Menunggu tugas',
    solving: 'Mengerjakan',
    stopped: 'Berhenti',
    error: 'Error',
  };

  // ---------------------------------------------------------------- render
  function render() {
    if (!state) return;
    const s = state;

    // header
    const statusText = STATUS_LABEL[s.status] || s.status;
    $('statusMain').textContent = statusText;

    let sub = '';
    if (s.status === 'waiting' && s.waitStartedAt) sub = fmtElapsed(state.now - s.waitStartedAt);
    if (s.status === 'solving' && s.taskStartedAt) sub = fmtElapsed(state.now - s.taskStartedAt);
    if (s.status === 'error' && s.lastError) sub = s.lastError;
    $('statusSub').textContent = sub || '\u00a0';

    // dot
    const dot = $('connDot');
    dot.className = 'dot ' + (s.status === 'waiting' ? 'on'
      : s.status === 'solving' ? 'busy'
        : s.status === 'error' ? 'err' : '');

    // akun + stats
    $('acctName').textContent = s.session ? `${s.session.username} (#${s.session.uid})` : '—';
    $('statSolved').textContent = s.stats.submitted;
    $('statSkipped').textContent = s.stats.skipped;

    // tombol play
    const play = $('btnPlay');
    const running = s.status === 'waiting' || s.status === 'solving';
    play.textContent = running ? 'STOP' : 'START';
    play.classList.toggle('stopping', running);

    // mode ekstensi: sembunyikan seluruh UI proxy/headless
    const isExtMode = s.solveMode === 'ext';
    renderExt();
    if (isExtMode && s.ext) {
      const pw = $('promptWrap'); if (pw) pw.hidden = true;
      const ca = $('captchaArea'); if (ca) ca.hidden = true;
      const ar = $('answerRow'); if (ar) ar.hidden = true;
      const ci = $('captchaImg'); if (ci) ci.hidden = true;
    } else {
      const ca = $('captchaArea'); if (ca) ca.hidden = false;
    }

    // panel verifikasi 1:1 (widget asli di browser pengguna)
    const live = isExtMode ? null : s.live;
    const lp = $('livePanel');
    if (lp) {
      lp.hidden = !live;
      if (live) {
        $('liveHost').textContent = live.host;
        const openBtn = $('liveOpen');
        if (openBtn) openBtn.href = live.url;
        const pacEl = $('livePac');
        if (pacEl) pacEl.textContent = live.pacUrl;
        const addrEl = $('liveProxyAddr');
        if (addrEl) addrEl.textContent = `127.0.0.1:${live.port}`;
        const pacInline = $('livePacInline');
        if (pacInline) pacInline.textContent = live.pacUrl;
        document.querySelectorAll('.lg-port').forEach((el) => { el.textContent = String(live.port); });
        // tugas baru -> reset hasil deteksi
        if (liveProbe !== live.probe) {
          liveProbe = live.probe;
          proxyOk = null;
          checkProxy(live);
        }
        renderLiveStatus();
        // buka sekali per tugas (reuse tab bernama ct_verify agar tidak menumpuk)
        if (liveOpenedFor !== live.url) {
          liveOpenedFor = live.url;
          try { window.open(live.url, 'ct_verify'); } catch { /* opsional */ }
        }
      } else {
        liveOpenedFor = null;
      }
    }

    // cermin status verifikasi: area captcha tidak kosong
    const mirror = $('liveMirror');
    if (mirror) {
      if (isExtMode) { mirror.hidden = true; }
      mirror.hidden = !live;
      if (live) {
        $('lmHost').textContent = live.host;
        const stepSeen = live.seen;
        const stepReady = live.ready;
        const stepToken = live.state === 'selesai';
        mirror.querySelectorAll('.lm-step').forEach((el) => {
          const k = el.dataset.step;
          const on = (k === 'seen' && stepSeen) || (k === 'ready' && stepReady) || (k === 'token' && stepToken);
          el.classList.toggle('on', !!on);
        });
        const ring = $('lmRing');
        ring.className = 'lm-ring' + (stepToken ? ' done' : '');
        $('lmTitle').textContent = stepToken
          ? 'Terverifikasi'
          : stepReady ? 'Widget siap — selesaikan di tab verifikasi'
            : 'Menunggu halaman verifikasi dibuka';
      }
    }

    // prompt
    const cur = s.current;
    const pw = $('promptWrap');
    if (cur && (cur.prompt || cur.label)) {
      pw.hidden = false;
      $('prompt').textContent = cur.prompt || 'Lihat gambar di bawah';
      const meta = [];
      if (cur.grid) meta.push(`Grid ${cur.grid.rows}×${cur.grid.cols} (${cur.grid.n} kotak)`);
      if (cur.grid) {
        meta.push(cur.isFinal
          ? 'ronde terakhir — tombol Verify'
          : 'ada gambar berikutnya — tombol Next');
      }
      if (cur.label) meta.push(cur.label);
      const m = $('promptMeta');
      m.textContent = meta.join(' · ');
      m.className = 'prompt-meta' + (cur.feedback ? ' error' : '');
      if (cur.feedback) m.textContent = cur.feedback;
    } else {
      pw.hidden = true;
    }

    // area jawaban hanya saat ada grid
    $('answerRow').hidden = !(cur && cur.grid);
    if (cur && cur.grid) {
      $('btnSubmit').textContent = cur.isFinal ? 'Verify' : 'Next';
      $('btnSubmit').title = cur.isFinal
        ? 'Kirim jawaban ronde terakhir'
        : 'Kirim pilihan lalu lanjut ke gambar berikutnya';
    }

    // gambar
    // Kunci ronde HARUS unik per ronde, bukan hanya prompt+grid:
    // reCAPTCHA memakai prompt sama berulang kali dengan gambar berbeda.
    const gridKey = cur && cur.grid
      ? `${cur.pageUrl}|${cur.roundSeq || 0}|${cur.roundId || ''}|${cur.grid.n}`
      : '';
    if (gridKey !== currentGridKey) {
      currentGridKey = gridKey;
      selected.clear();
      updateSelectedCount();
    }

    // tombol "stop setelah tugas ini"
    const saRow = $('stopAfterRow');
    if (saRow) {
      const showSa = (s.status === 'solving' || s.status === 'waiting' || s.status === 'stopped');
      saRow.hidden = !showSa;
      const b = $('btnStopAfter');
      if (b) {
        const active = !!s.stopAfterTask;
        b.classList.toggle('on', active);
        b.textContent = active ? '\u23F9 Akan berhenti setelah tugas ini' : '\u23F9 Stop setelah tugas ini';
        b.disabled = s.status === 'stopped';
      }
    }

    // empty state
    const showEmpty = !cur;
    $('emptyState').hidden = !showEmpty;
    if (showEmpty) {
      $('emptyState').querySelector('div:nth-child(2)').textContent =
        s.status === 'waiting' ? 'Menunggu tugas…'
          : s.status === 'solving' ? 'Menyiapkan captcha…'
            : s.status === 'stopped' ? 'Berhenti'
              : 'Tekan START untuk mulai';
    }
    $('captchaImg').hidden = showEmpty;
    overlay.hidden = !(cur && cur.grid);
  }

  /**
   * Muat TILE ASLI dari Google (bukan screenshot) lalu susun sebagai grid.
   * Klik kotak ditangani di lapisan overlay transparan.
   */
  async function loadTiles() {
    if (imgLoading) return;
    imgLoading = true;
    try {
      const r = await api('/api/tiles');
      if (!r || !r.tiles || !r.tiles.length) return;
      const grid = { rows: r.rows, cols: r.cols, n: r.n || r.tiles.length };
      buildTileGrid(r.tiles, grid);
      imgEl.hidden = true;          // tile menggantikan gambar tunggal
      imageKind = 'tiles';
    } catch {
      /* polling berikutnya mencoba lagi */
    } finally {
      imgLoading = false;
    }
  }

  /** Susun tile (data URI) dalam grid + overlay nomor. */
  function buildTileGrid(tiles, grid) {
    overlay.innerHTML = '';
    overlay.style.gridTemplateRows = `repeat(${grid.rows}, 1fr)`;
    overlay.style.gridTemplateColumns = `repeat(${grid.cols}, 1fr)`;
    overlay.hidden = false;

    for (let i = 0; i < tiles.length; i++) {
      const cell = document.createElement('div');
      cell.className = 'cell';
      cell.dataset.n = String(i + 1);

      if (tiles[i]) {
        const img = document.createElement('img');
        img.src = tiles[i];
        img.alt = String(i + 1);
        img.className = 'tile';
        cell.appendChild(img);
      }
      const num = document.createElement('span');
      num.className = 'num';
      num.textContent = String(i + 1);
      cell.appendChild(num);

      cell.addEventListener('click', () => toggleCell(i + 1, cell));
      overlay.appendChild(cell);
    }

    for (const n of selected) {
      const c = overlay.querySelector(`.cell[data-n="${n}"]`);
      if (c) c.classList.add('sel');
    }
    // overlay menutupi seluruh area gambar karena tile = overlay itu sendiri
    overlay.style.left = '0';
    overlay.style.top = '0';
    overlay.style.width = '100%';
    overlay.style.height = '100%';
  }

  function toggleCell(n, el) {
    if (selected.has(n)) { selected.delete(n); el.classList.remove('sel'); }
    else { selected.add(n); el.classList.add('sel'); }
    updateSelectedCount();
  }

  function updateSelectedCount() {
    const arr = [...selected].sort((a, b) => a - b);
    $('selectedCount').textContent = arr.length ? `Dipilih: ${arr.join(', ')}` : '';
    $('btnSubmit').disabled = arr.length === 0;
  }

  // ---------------------------------------------------------------- live widget
  // Widget captcha ASLI dari halaman captcha (streaming JPEG), bukan screenshot
  // statis. Klik/ketik diteruskan ke halaman tersebut.
  let liveOpenedFor = null;
  let extInstalled = null;      // null=belum diketahui, true/false
  let extLastTaskKey = null;    // kunci iframe (taskId|targetUrl)
  let extLastSendKey = null;    // kunci pengiriman task ke ekstensi
  let extWatchdog = null;       // timer auto-fallback iframe -> popup
  let extFrameUrl = null;
  let lastErrorSeen = null;
  let extPageTaskId = null;     // taskId yang benar-benar termuat di iframe
  let extHardReloaded = null;   // taskId yang sudah dipaksa reload sekali
  let extTaskStartedAt = 0;     // kapan iframe tugas ini mulai dimuat
  let liveProbe = null;     // probe tugas yang sedang diperiksa
  let proxyOk = null;       // null=belum diperiksa, true/false

  /**
   * Deteksi apakah browser benar-benar melewati proxy.
   * Hanya proxy kita yang tahu nilai `probe`, jadi balasan yang cocok
   * membuktikan permintaan tidak langsung ke situs asli.
   */
  async function checkProxy(live) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const r = await fetch(`http://${live.host}/__ct/state?probe=${encodeURIComponent(live.probe)}`,
        { cache: 'no-store', signal: ctrl.signal });
      const j = await r.json();
      proxyOk = !!(j && j.probe === live.probe);
    } catch {
      proxyOk = false;
    } finally {
      clearTimeout(timer);
      renderLiveStatus();
    }
  }

  /** Tampilkan hasil deteksi pada panel. */
  function renderLiveStatus() {
    const box = $('liveStatus');
    const txt = $('liveStatusText');
    if (!box || !txt) return;
    const live = state && state.live;
    if (!live) { box.className = 'live-status'; txt.textContent = '—'; return; }

    if (live.seen) {
      box.className = 'live-status seen';
      txt.textContent = 'Halaman verifikasi sudah dimuat di browser Anda.';
      return;
    }
    if (proxyOk === true) {
      box.className = 'live-status ok';
      txt.textContent = 'Proxy aktif — buka verifikasi untuk mulai.';
      return;
    }
    if (proxyOk === false) {
      box.className = 'live-status warn';
      const g = $('liveGuide');
      if (g) g.open = true;   // tampilkan langkah penyetelan saat gagal
      txt.textContent = `Proxy belum aktif. Atur proxy HTTP browser ke 127.0.0.1:${live.port} `
        + 'atau gunakan URL PAC di bawah, lalu cek ulang.';
      return;
    }
    box.className = 'live-status';
    txt.textContent = 'Memeriksa proxy…';
  }

  /** Panel "buka verifikasi": widget asli di browser pengguna. */
  function initLive() {
    const copy = $('liveCopy');
    if (copy) {
      copy.addEventListener('click', async () => {
        if (!state || !state.live) return;
        try {
          await navigator.clipboard.writeText(state.live.pacUrl);
          toast('URL PAC disalin');
        } catch { /* opsional */ }
      });
    }

    const here = $('liveHere');
    if (here) {
      here.addEventListener('click', () => {
        if (!state || !state.live) return;
        // tampilkan captcha di tab yang sama (origin asli)
        location.href = state.live.url;
      });
    }

    const retry = $('liveRetry');
    if (retry) {
      retry.addEventListener('click', () => {
        if (!state || !state.live) return;
        proxyOk = null;
        renderLiveStatus();
        checkProxy(state.live);
      });
    }

    // periksa berkala selama tugas aktif dan halaman belum dimuat
    setInterval(() => {
      if (!state || !state.live) return;
      if (state.live.seen) return;
      if (liveProbe === state.live.probe && proxyOk !== null) return;
      liveProbe = state.live.probe;
      checkProxy(state.live);
    }, 4000);
  }

  // ------------------------------------------------------------- ekstensi
  /**
   * Ekstensi memakai jalur pesan window <-> content script (bridge_localhost.js).
   * Halaman ini tidak bisa memeriksa keberadaan ekstensi secara langsung,
   * jadi kita kirim PING dan menunggu balasan CT_EXT_HELLO.
   */
  function initExt() {
    // Halaman verifikasi (iframe) melapor tugas yang benar-benar termuat.
    window.addEventListener('message', (e) => {
      const d = e.data;
      if (!d || d.source !== 'ct-ext-page' || d.type !== 'LOADED') return;
      extPageTaskId = d.taskId || null;
      clog('iframe LOADED', {
        taskId: d.taskId, host: d.host,
        aktif: state && state.ext ? state.ext.taskId : null,
      });
      if (state && state.ext && d.taskId && d.taskId !== state.ext.taskId) {
        // Iframe masih menampilkan tugas lama -> paksa muat ulang.
        clog('iframe menampilkan tugas lama -> reload paksa', {
          dimuat: d.taskId, aktif: state.ext.taskId,
        }, 'warn');
        forceExtFrame();
      } else {
        renderExt();
      }
    });

    window.addEventListener('message', (e) => {
      if (e.source !== window) return;
      const d = e.data;
      if (!d || d.source !== 'ct-ext') return;
      if (d.type === 'CT_EXT_HELLO') {
        extInstalled = true;
        // kirim kredensial sekali setelah terhubung
        postExt({ type: 'CT_EXT_INIT', token: TOKEN, baseUrl: location.origin });
        if (state && state.ext) postExt({ type: 'CT_EXT_TASK_UPDATE', task: state.ext });
        renderExt();
      }
      if (d.type === 'CT_EXT_INIT_ACK') {
        if (!d.ok) extInstalled = false;
        renderExt();
      }
    });

    // coba beberapa kali: service worker kadang butuh waktu bangun
    const ping = () => postExt({ type: 'CT_EXT_PING' });
    [0, 250, 700, 1500, 3000].forEach((ms) => setTimeout(ping, ms));
    // bila tidak ada balasan, anggap ekstensi belum terpasang
    setTimeout(() => {
      if (extInstalled === null) { extInstalled = false; renderExt(); }
    }, 3600);

    const skip = $('extSkip');
    if (skip) skip.addEventListener('click', () => { post('/api/skip', {}).catch(() => {}); });
    const reload = $('extReload');
    if (reload) reload.addEventListener('click', () => {
      if (!state || !state.ext) return;
      extFrameUrl = null;                    // paksa muat ulang di render()
      renderExt();
    });
    const fb = $('extFallback');
    if (fb) fb.addEventListener('click', () => postExt({ type: 'CT_EXT_FALLBACK' }));
    const inc = $('extIncognito');
    if (inc) inc.addEventListener('click', () => postExt({ type: 'CT_EXT_FALLBACK', incognito: true }));

  }

  /** Matikan iframe Opsi A (dipakai saat pindah ke Opsi B / tugas selesai). */
  function blankExtFrame() {
    const frame = $('extFrame');
    if (frame && frame.src && frame.src !== 'about:blank') frame.src = 'about:blank';
    extLastTaskKey = null;
  }

  /** Muat ulang iframe secara paksa (dokumen lama tidak boleh bertahan). */
  function forceExtFrame() {
    const frame = $('extFrame');
    if (!frame || !state || !state.ext) return;
    extLastTaskKey = null;
    clog('paksa muat ulang iframe', { taskId: state.ext.taskId, host: state.ext.host });
    try { frame.src = 'about:blank'; } catch { /* opsional */ }
    setTimeout(() => {
      if (!state || !state.ext) return;
      frame.src = state.ext.targetUrl + '&_=' + Date.now();
      extLastTaskKey = `${state.ext.taskId}|${state.ext.targetUrl}`;
    }, 60);
  }

  function postExt(msg) {
    try { window.postMessage({ source: 'ctsolver-ui', ...msg }, location.origin); } catch { /* opsional */ }
  }

  /** Render panel ekstensi (Opsi A: iframe di dashboard). */
  function renderExt() {
    const panel = $('extPanel');
    if (!panel) return;
    const ext = state && state.ext;
    const isExt = state && state.solveMode === 'ext';
    panel.hidden = !(isExt && ext);
    if (!isExt || !ext) {
      extLastTaskKey = null; extLastSendKey = null; extFrameUrl = null;
      extPageTaskId = null; extTaskStartedAt = 0;
      if (extWatchdog) { clearTimeout(extWatchdog); extWatchdog = null; }
      return;
    }

    $('extHost').textContent = ext.host;
    $('extBadge').textContent = ext.type + (ext.enterprise ? ' · enterprise' : '');

    const dot = $('extDot');
    dot.className = 'ext-dot' + (ext.state === 'selesai' ? ' ok' : ext.state === 'error' ? ' err' : '');

    const wrap = $('extFrameWrap');
    const note = $('extNote');
    const usePopup = ext.modePreference && ext.modePreference !== 'iframe';
    const hiddenV3 = !!ext.isV3 && !ext.forceIframe;
    const missing = extInstalled !== true;

    // Jangan pernah memuat situs asli: bila ekstensi belum ada, tampilkan
    // instruksi, bukan iframe yang akan membuka halaman aslinya.
    if (missing) {
      wrap.hidden = true;
      note.hidden = false;
      blankExtFrame();
      note.textContent = extInstalled === null
        ? 'Memeriksa ekstensi…'
        : 'Ekstensi belum terpasang. Buka chrome://extensions (atau vivaldi://extensions), '
          + 'aktifkan Developer mode, lalu Load unpacked ke folder "extension/" di dalam '
          + 'proyek ctsolver. Setelah itu muat ulang halaman ini.';
      return;
    }

    wrap.hidden = usePopup || hiddenV3;
    note.hidden = !(usePopup || hiddenV3);
    // Opsi A dan Opsi B tidak boleh hidup bersamaan.
    if (usePopup || hiddenV3) blankExtFrame();
    if (ext.modePreference === 'incognito') {
      note.textContent = 'Verifikasi dibuka di jendela Incognito (storage bersih). '
        + 'Wajib: aktifkan "Allow in Incognito" untuk ekstensi ini di chrome://extensions.';
    } else if (usePopup) {
      note.textContent = 'Verifikasi dibuka di jendela/tab terpisah. Akan kembali otomatis setelah selesai. '
        + 'Bila tertutup, tekan "Popup" untuk membuka lagi.';
    } else if (hiddenV3) {
      note.textContent = 'reCAPTCHA v3 diselesaikan otomatis oleh ekstensi…';
    } else if (ext.isV3) {
      note.textContent = 'reCAPTCHA v3 dijalankan di iframe (pilihan Anda)…';
    }

    if (!usePopup && !hiddenV3) {
      const key = `${ext.taskId}|${ext.targetUrl}`;
      if (key !== extLastTaskKey) {
        extLastTaskKey = key;
        extPageTaskId = null;
        extTaskStartedAt = Date.now();
        extFrameUrl = ext.targetUrl + '&_=' + Date.now();
        $('extFrame').src = extFrameUrl;
      }

      // Deteksi cepat tugas basi: halaman harus melapor taskId aktif.
      if (extPageTaskId !== ext.taskId && extHardReloaded !== ext.taskId
          && extTaskStartedAt && Date.now() - extTaskStartedAt > 3000) {
        extHardReloaded = ext.taskId;
        clog('iframe belum melapor tugas aktif -> reload paksa', {
          taskId: ext.taskId, dimuat: extPageTaskId, host: ext.host,
        }, 'warn');
        forceExtFrame();
      }
    }

    // beri tahu ekstensi hanya saat tugas/mode berubah
    const sendKey = `${ext.taskId}|${ext.modePreference}|${ext.targetUrl}`;
    if (sendKey !== extLastSendKey) {
      extLastSendKey = sendKey;
      clog('tugas tampil di UI', {
        taskId: ext.taskId, type: ext.type, host: ext.host,
        mode: ext.modePreference, seq: ext.seq,
      });
      postExt({ type: 'CT_EXT_TASK_UPDATE', task: ext });

      // Watchdog: bila iframe tidak siap dalam 20 detik, pindah ke Opsi B.
      if (extWatchdog) { clearTimeout(extWatchdog); extWatchdog = null; }
      if (!usePopup && !hiddenV3) {
        const tid = ext.taskId;
        extWatchdog = setTimeout(() => {
          if (!state || !state.ext) return;
          if (state.ext.taskId !== tid) return;
          if (state.ext.ready) return;
          if (state.ext.modePreference !== 'iframe') return;
          // Percobaan pertama: paksa muat ulang iframe (dokumen lama/stuck).
          if (extHardReloaded !== tid) {
            extHardReloaded = tid;
            forceExtFrame();
            toast('Memuat ulang halaman verifikasi…');
            return;
          }
          clog('watchdog: beralih ke popup', { taskId: tid }, 'warn');
          postExt({ type: 'CT_EXT_FALLBACK' });
          toast('Iframe belum siap — beralih ke popup');
        }, 20000);
      }
    }
  }

  // ---------------------------------------------------------------- polling
  async function poll() {
    try {
      state = await api('/api/state');
      if (state.lastError && state.lastError !== lastErrorSeen) {
        lastErrorSeen = state.lastError;
        toast(state.lastError);
      } else if (!state.lastError) {
        lastErrorSeen = null;
      }
      render();
    } catch (e) {
      $('statusMain').textContent = 'Terputus';
      $('statusSub').textContent = e.message;
      $('connDot').className = 'dot err';
    }
  }

  function startPolling() {
    if (polling) return;
    poll();
    polling = setInterval(poll, 400);
  }

  // ---------------------------------------------------------------- actions
  async function onPlay() {
    const running = state && (state.status === 'waiting' || state.status === 'solving');
    try {
      if (running) { await api('/api/stop', { method: 'POST' }); toast('Dihentikan'); }
      else { await api('/api/start', { method: 'POST' }); toast('Mulai bekerja'); }
      await poll();
    } catch (e) { toast(e.message); }
  }

  async function onSubmit() {
    const cells = [...selected].sort((a, b) => a - b);
    if (!cells.length) return;
    try {
      await api('/api/answer', { method: 'POST', body: JSON.stringify({ cells }) });
      toast(`Mengirim kotak ${cells.join(', ')}`);
      selected.clear();
      updateSelectedCount();
    } catch (e) { toast(e.message); }
  }

  async function onSkip() {
    try { await api('/api/skip', { method: 'POST' }); toast('Skip'); } catch (e) { toast(e.message); }
  }

  async function onReload() {
    try { await api('/api/reload', { method: 'POST' }); toast('Memuat gambar baru'); } catch (e) { toast(e.message); }
  }

  async function onReclick() {
    try { await api('/api/reclick', { method: 'POST' }); toast('Klik checkbox'); } catch (e) { toast(e.message); }
  }

  async function onQuit() {
    if (!confirm('Keluar dari ctsolver dan hentikan server lokal?')) return;
    try { await api('/api/quit', { method: 'POST' }); } catch { /* server akan mati */ }
    document.body.innerHTML =
      '<div style="display:grid;place-items:center;height:100vh;font-family:sans-serif">'
      + '<div style="text-align:center"><h2>ctsolver dihentikan</h2>'
      + '<p>Server lokal sudah ditutup. Anda bisa menutup tab ini.</p></div></div>';
  }

  async function onLogout() {
    if (!confirm('Logout dari akun worker ini?')) return;
    try {
      const r = await api('/api/logout', { method: 'POST' });
      if (r.error) toast(r.error); else toast('Logout');
      await loadSettings();
      await poll();
    } catch (e) { toast(e.message); }
  }

  // ---------------------------------------------------------------- settings
  async function loadSettings() {
    try {
      const cfg = await api('/api/settings');

      $('setAccount').textContent = cfg.accountLabel || '—';
      $('setSkips').textContent = cfg.skipsLeft != null ? String(cfg.skipsLeft) : '—';

      // tipe captcha
      const sel = $('setType');
      if (!sel.dataset.filled) {
        sel.innerHTML = '<option value="">All types</option>'
          + (cfg.types || []).map((t) => `<option value="${t.type}">${t.label}</option>`).join('');
        sel.dataset.filled = '1';
      }
      sel.value = cfg.type || '';

      $('setSound').checked = !!cfg.sound;
      $('setVibrate').checked = !!cfg.vibrate;
      $('setFuncaptcha').checked = !!cfg.includeFuncaptcha;
      $('setDark').checked = cfg.dark !== false;
      const ps = $('setPriority');
      if (ps && !ps.dataset.filled) {
        let html = '';
        for (let v = 0; v <= 100; v += 5) html += `<option value="${v}">${v}%</option>`;
        ps.innerHTML = html;
        ps.dataset.filled = '1';
      }
      if (ps) ps.value = String(cfg.priority != null ? cfg.priority : '0');

      const em = cfg.extMode === 'popup' ? 'popup' : 'iframe';
      document.querySelectorAll('input[name="extMode"]').forEach((r) => { r.checked = r.value === em; });
      $('setIdle').value = Math.round((cfg.idleMs || 600000) / 60000);
      $('setRetry').value = cfg.retryDelayMs || 3000;

      document.body.classList.toggle('light', cfg.dark === false);
      document.body.classList.toggle('dark', cfg.dark !== false);

      // daftar akun
      const list = $('accountList');
      list.innerHTML = (cfg.accounts || []).map((a) => `
        <div class="account-item ${a.active ? 'active' : ''}">
          <div>
            <div>${a.username || a.name}</div>
            <div class="role">${a.name} · ${a.role}</div>
          </div>
          ${a.active ? '<span class="role">aktif</span>'
    : `<button class="btn btn-ghost" data-login="${a.name}" style="padding:6px 10px;font-size:12px">Login</button>`}
        </div>`).join('') || '<div class="row-value">Tidak ada akun tersimpan</div>';

      list.querySelectorAll('[data-login]').forEach((b) => {
        b.addEventListener('click', async () => {
          b.disabled = true;
          try {
            const r = await api('/api/login', { method: 'POST', body: JSON.stringify({ account: b.dataset.login }) });
            if (r.error) toast(r.error); else toast('Login sebagai ' + r.username);
            await loadSettings(); await poll();
          } catch (e) { toast(e.message); } finally { b.disabled = false; }
        });
      });
    } catch (e) {
      toast(e.message);
    }
  }

  async function saveSettings() {
    try {
      const body = {
        type: $('setType').value || null,
        sound: $('setSound').checked,
        vibrate: $('setVibrate').checked,
        includeFuncaptcha: $('setFuncaptcha').checked,
        dark: $('setDark').checked,
        extMode: (document.querySelector('input[name="extMode"]:checked') || {}).value || 'iframe',
        priority: Number($('setPriority').value || 0),
        idleMs: Math.max(1, Number($('setIdle').value) || 10) * 60000,
        retryDelayMs: Math.max(500, Number($('setRetry').value) || 3000),
      };
      await api('/api/settings', { method: 'POST', body: JSON.stringify(body) });
      document.body.classList.toggle('light', !body.dark);
      toast('Pengaturan disimpan');
      await poll();
    } catch (e) { toast(e.message); }
  }

  function openSettings() {
    $('settingsSheet').hidden = false;
    loadSettings();
  }
  function closeSettings() { $('settingsSheet').hidden = true; }

  // ---------------------------------------------------------------- boot
  async function boot() {
    // token dari server (path /token, same-origin)
    const r = await fetch('/token', { cache: 'no-store' });
    TOKEN = (await r.text()).trim();

    $('btnPlay').addEventListener('click', onPlay);
    $('btnExit').addEventListener('click', onQuit);
    $('btnSubmit').addEventListener('click', onSubmit);
    $('btnSkip').addEventListener('click', onSkip);
    $('btnReload').addEventListener('click', onReload);
    $('btnReclick').addEventListener('click', onReclick);
    $('btnSettings').addEventListener('click', openSettings);
    $('btnCloseSettings').addEventListener('click', closeSettings);
    $('btnSettingsClose2').addEventListener('click', closeSettings);
    $('btnSettingsSave').addEventListener('click', saveSettings);
    $('btnLogout').addEventListener('click', onLogout);
    $('btnStopAfter').addEventListener('click', async () => {
      const on = !(state && state.stopAfterTask);
      try {
        await post('/api/stop-after', { value: on });
        clog(on ? 'stop-after diaktifkan' : 'stop-after dibatalkan', { status: state && state.status });
        toast(on ? 'Akan berhenti setelah tugas ini selesai' : 'Batal berhenti otomatis');
      } catch (e) { toast(e.message); }
      await poll();
    });

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeSettings();
      if (e.key === 'Enter' && !e.repeat && $('settingsSheet').hidden && state
        && state.current && state.current.grid) {
        onSubmit();
      }
    });

    clog('dashboard dibuka', { ua: navigator.userAgent.slice(0, 80) });
    initLive();
    initExt();
    startPolling();
    loadSettings();
  }

  boot().catch((e) => {
    document.body.innerHTML = `<pre style="padding:20px;color:#f66">Gagal memuat UI:
${e.message}</pre>`;
  });
})();
