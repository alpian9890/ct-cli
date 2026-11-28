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

    // prompt
    const cur = s.current;
    const pw = $('promptWrap');
    if (cur && (cur.prompt || cur.label)) {
      pw.hidden = false;
      $('prompt').textContent = cur.prompt || 'Lihat gambar di bawah';
      const meta = [];
      if (cur.grid) meta.push(`Grid ${cur.grid.rows}×${cur.grid.cols} (${cur.grid.n} kotak)`);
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

    // gambar
    const gridKey = cur && cur.grid ? `${cur.pageUrl}|${cur.grid.n}|${cur.prompt || ''}` : '';
    if (gridKey !== currentGridKey) {
      currentGridKey = gridKey;
      selected.clear();
      updateSelectedCount();
      if (cur && cur.grid) loadImage('grid');
      else if (cur) loadImage('widget');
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

  async function loadImage(kind) {
    if (imgLoading) return;
    imgLoading = true;
    try {
      const r = kind === 'grid' ? await api('/api/grid-image') : await api('/api/widget-image');
      if (!r || !r.image) return;
      imgEl.src = `data:image/jpeg;base64,${r.image}`;
      imgEl.hidden = false;
      imageKind = kind;
      if (kind === 'grid' && r.grid) {
        buildOverlay(r.grid);
        // tunggu gambar ter-decode agar ukuran akurat
        if (imgEl.decode) { imgEl.decode().catch(() => {}).then(syncOverlay) } else syncOverlay();
      } else {
        overlay.hidden = true;
      }
    } catch (e) {
      /* diamkan; polling berikutnya akan mencoba lagi */
    } finally {
      imgLoading = false;
    }
  }

  function buildOverlay(grid) {
    const { rows, cols, n } = grid;
    overlay.innerHTML = '';
    overlay.style.gridTemplateRows = `repeat(${rows}, 1fr)`;
    overlay.style.gridTemplateColumns = `repeat(${cols}, 1fr)`;
    overlay.hidden = false;
    for (let i = 1; i <= n; i++) {
      const cell = document.createElement('div');
      cell.className = 'cell';
      cell.dataset.n = String(i);
      cell.innerHTML = `<span class="num">${i}</span>`;
      cell.addEventListener('click', () => toggleCell(i, cell));
      overlay.appendChild(cell);
    }
    // sinkronkan pilihan lama
    for (const n2 of selected) {
      const c = overlay.querySelector(`.cell[data-n="${n2}"]`);
      if (c) c.classList.add('sel');
    }
  }

  /**
   * Tempelkan overlay tepat di atas area gambar yang benar-benar tampil.
   * Gambar memakai object-fit: contain, jadi kita hitung kotak kontennya
   * sendiri agar kotak bernomor tidak bergeser.
   */
  function syncOverlay() {
    if (!imgEl || imgEl.hidden) return;
    const area = $('captchaArea').getBoundingClientRect();
    const rect = imgEl.getBoundingClientRect();
    if (!rect.width || !rect.height) return;

    // posisi relatif terhadap .captcha-area
    overlay.style.left = `${rect.left - area.left}px`;
    overlay.style.top = `${rect.top - area.top}px`;
    overlay.style.width = `${rect.width}px`;
    overlay.style.height = `${rect.height}px`;
    overlay.style.right = 'auto';
    overlay.style.bottom = 'auto';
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

  // ---------------------------------------------------------------- polling
  async function poll() {
    try {
      state = await api('/api/state');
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

    window.addEventListener('resize', () => syncOverlay());
    window.addEventListener('orientationchange', () => setTimeout(syncOverlay, 250));

    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') closeSettings();
      if (e.key === 'Enter' && !e.repeat && $('settingsSheet').hidden && state
        && state.current && state.current.grid) {
        onSubmit();
      }
    });

    startPolling();
    loadSettings();
  }

  boot().catch((e) => {
    document.body.innerHTML = `<pre style="padding:20px;color:#f66">Gagal memuat UI:
${e.message}</pre>`;
  });
})();
