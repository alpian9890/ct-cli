'use strict';
/**
 * webapp/server.js — server HTTP lokal untuk mode `ctsolver start --local`.
 *
 * Hanya mendengarkan 127.0.0.1 (localhost). Menyajikan UI dan API JSON.
 *
 * Keamanan:
 *   - bind 127.0.0.1 saja
 *   - token acak per proses; wajib disertakan pada setiap request API
 *     (dikirim ke browser lewat URL saat pertama dibuka)
 *   - tidak ada endpoint yang mengeksekusi perintah shell
 */

const http = require('http');
const crypto2 = require('crypto');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { URL } = require('url');

const ui = require('../lib/ui');
const captchaTypes = require('../captchatypes');

const ASSETS = path.join(__dirname, 'public');
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.woff2': 'font/woff2',
};

function readAsset(rel) {
  const name = path.normalize(rel).replace(/^([.][.][/\\])+/, '').replace(/^[/\\]+/, '');

  // 1) aset tertanam (hasil build SEA): tersedia sebagai __CT_ASSETS
  const embedded = globalThis.__CT_ASSETS;
  if (embedded && Object.prototype.hasOwnProperty.call(embedded, name)) {
    return Buffer.from(embedded[name], 'utf8');
  }

  // 2) fallback: baca dari disk (saat dijalankan dari sumber)
  const file = path.join(ASSETS, name);
  if (!file.startsWith(ASSETS)) return null;
  try {
    return fs.readFileSync(file);
  } catch {
    return null;
  }
}

function parseRequestUrl(req) {
  const host = String(req.headers.host || 'localhost').replace(/[\r\n]/g, '') || 'localhost';
  const raw = String(req.url || '/').replace(/^\/+/, '/');
  return new URL(raw, `http://${host}`);
}

/**
 * Jalankan server.
 * @param {{engine:object, port:number, host?:string, session:object, actions:object}} opts
 * @returns {Promise<{server:http.Server, port:number, url:string, close:Function}>}
 */
async function startServer({ web, port = 8080, host = '127.0.0.1', allowBump = true, actions }) {
  const token = crypto.randomBytes(24).toString('hex');
  let frameSocket = null;
  const sockets = new Set();

  const server = http.createServer(async (req, res) => {
    try {
      const u = parseRequestUrl(req);

      // --- CORS untuk ekstensi -----------------------------------------
      // Service worker ekstensi memanggil /api/ext/* dengan header x-ct-token,
      // sehingga browser mengirim preflight OPTIONS lebih dulu.
      if (u.pathname.startsWith('/api/ext/')) {
        res.setHeader('Access-Control-Allow-Origin', '*');
        res.setHeader('Access-Control-Allow-Headers', 'content-type, x-ct-token');
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Max-Age', '600');
        if (req.method === 'OPTIONS') { res.writeHead(204); return res.end(); }
      }

      // --- aset statis -------------------------------------------------
      if (!u.pathname.startsWith('/api/')) {
        if (u.pathname === '/token') {
          // halaman utama menerima token lewat path agar tidak muncul di query log
          res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          return res.end(token);
        }
        if (u.pathname === '/') {
          const html = readAsset('index.html');
          if (!html) { res.writeHead(500); return res.end('index.html tidak ditemukan'); }
          res.writeHead(200, { 'Content-Type': MIME['.html'], 'Cache-Control': 'no-store' });
          return res.end(html);
        }
        const asset = readAsset(u.pathname.replace(/^\/+/, ''));
        if (!asset) { res.writeHead(404); return res.end('not found'); }
        res.writeHead(200, {
          'Content-Type': MIME[path.extname(u.pathname)] || 'application/octet-stream',
          'Cache-Control': 'no-store',
        });
        return res.end(asset);
      }

      // --- API ---------------------------------------------------------
      // token wajib (kecuali /api/ping untuk health check sederhana)
      const given = req.headers['x-ct-token'] || u.searchParams.get('t');
      if (given !== token) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify({ error: 'token tidak valid' }));
      }

      const json = (obj, code = 200) => {
        res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(obj));
      };

      const readBody = () => new Promise((resolve) => {
        let d = '';
        req.on('data', (c) => { d += c; if (d.length > 1e6) req.destroy(); });
        req.on('end', () => {
          try { resolve(d ? JSON.parse(d) : {}); } catch { resolve({}); }
        });
      });

      // log dari dashboard (klien) -> berkas log yang sama
      if (u.pathname === '/api/log' && req.method === 'POST') {
        const b = await readBody();
        return json(actions.logClient ? actions.logClient(b) : { ok: false });
      }

      // status
      if (u.pathname === '/api/state') {
        return json({
          ...web.snapshot(),
          types: captchaTypes.table(),
          settings: actions.getSettings(),
          now: Date.now(),
        });
      }

      // --- API ekstensi (Phase 0) ------------------------------------
      if (u.pathname === '/api/ext/task') {
        return json({ task: web.extTask ? web.extTask() : null, solveMode: web.solveMode || null });
      }
      if (u.pathname === '/api/ext/ready' && req.method === 'POST') {
        const b = await readBody();
        return json(web.onExtReady ? web.onExtReady(b.taskId, b.mode) : { ok: false });
      }
      if (u.pathname === '/api/ext/token' && req.method === 'POST') {
        const b = await readBody();
        return json(web.onExtToken ? web.onExtToken(b.taskId, b.token) : { ok: false });
      }
      if (u.pathname === '/api/ext/action' && req.method === 'POST') {
        const b = await readBody();
        return json(web.onExtAction ? web.onExtAction(b.taskId, b.type) : { ok: false });
      }
      if (u.pathname === '/api/ext/error' && req.method === 'POST') {
        const b = await readBody();
        return json(web.onExtError ? web.onExtError(b.taskId, b.code, b.message) : { ok: false });
      }

      if (u.pathname === '/api/start') {
        return json(web.start());
      }
      if (u.pathname === '/api/stop-after' && req.method === 'POST') {
        const b = await readBody();
        return json(web.setStopAfter ? web.setStopAfter(b.value) : { ok: false });
      }
      if (u.pathname === '/api/stop') {
        return json(web.stop());
      }
      if (u.pathname === '/api/quit') {
        json({ ok: true });
        // beri waktu respons terkirim
        setTimeout(() => actions.quit(), 150);
        return;
      }

      // gambar: tile ASLI dari Google (bukan screenshot)
      if (u.pathname === '/api/tiles') {
        const t = await web.tiles();
        return json(t || { tiles: [] });
      }

      // aksi captcha
      if (u.pathname === '/api/answer' && req.method === 'POST') {
        const body = await readBody();
        const cells = Array.isArray(body.cells) ? body.cells.map(Number) : [];
        return json(web.command({ type: 'answer', cells }));
      }
      if (u.pathname === '/api/skip' && req.method === 'POST') {
        return json(web.command({ type: 'skip' }));
      }
      if (u.pathname === '/api/reload' && req.method === 'POST') {
        return json(web.command({ type: 'reload' }));
      }
      if (u.pathname === '/api/reclick' && req.method === 'POST') {
        return json(web.command({ type: 'reclick' }));
      }

      // pengaturan
      if (u.pathname === '/api/settings' && req.method === 'GET') {
        return json(actions.getSettings());
      }
      if (u.pathname === '/api/settings' && req.method === 'POST') {
        const body = await readBody();
        return json(actions.setSettings(body));
      }

      // tipe captcha aktif
      if (u.pathname === '/api/type' && req.method === 'POST') {
        const body = await readBody();
        return json(actions.setType(body.type || null));
      }
      if (u.pathname === '/api/chrome') {
        return json(actions.chromeStatus());
      }

      // relay input ke widget captcha asli
      if (u.pathname === '/api/tap' && req.method === 'POST') {
        const b = await readBody();
        return json(await web.tap(Number(b.x) || 0, Number(b.y) || 0));
      }
      if (u.pathname === '/api/input/type' && req.method === 'POST') {
        const b = await readBody();
        return json(await web.typeText(String(b.text || '')));
      }
      if (u.pathname === '/api/key' && req.method === 'POST') {
        const b = await readBody();
        return json(await web.key(String(b.name || '')));
      }

      // akun
      if (u.pathname === '/api/accounts') {
        return json(actions.listAccounts());
      }
      if (u.pathname === '/api/login' && req.method === 'POST') {
        const body = await readBody();
        return json(await actions.login(body));
      }
      if (u.pathname === '/api/logout' && req.method === 'POST') {
        return json(await actions.logout());
      }

      res.writeHead(404, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ error: 'endpoint tidak dikenal' }));
    } catch (e) {
      if (res.headersSent) {
        try { res.destroy(); } catch { /* opsional */ }
        return;
      }
      const code = e && e.code === 'ERR_INVALID_URL' ? 400 : 500;
      res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
      return res.end(JSON.stringify({ error: e ? e.message : 'server error' }));
    }
  });

  server.on('connection', (s) => {
    sockets.add(s);
    s.on('close', () => sockets.delete(s));
  });

  // coba port, naik bila sibuk (hanya untuk mode default tanpa port eksplisit)
  const listen = (p) => new Promise((resolve, reject) => {
    const onErr = (e) => {
      server.removeListener('listening', onOk);
      reject(e);
    };
    const onOk = () => {
      server.removeListener('error', onErr);
      resolve();
    };
    server.once('error', onErr);
    server.once('listening', onOk);
    server.listen(p, host);
  });

  let used = port;
  try {
    await listen(port);
    used = server.address().port;
  } catch (e) {
    if (e.code === 'EADDRINUSE' && allowBump) {
      const next = await findFree(port + 1);
      await listen(next);
      used = server.address().port;
    } else {
      throw e;
    }
  }

  const url = `http://localhost:${used}/`;

  frameSocket = attachFrameSocket(server, { token, getFrames: () => {} });
  // teruskan frame JPEG dari sesi captcha ke browser pengguna
  web.setFrameSink((buf) => frameSocket.broadcast(buf));

  return {
    server,
    port: used,
    url,
    token,
    frames: frameSocket,
    async close() {
      try { frameSocket.closeAll(); } catch { /* opsional */ }
      await new Promise((resolve) => {
        server.close(() => resolve());
        for (const s of sockets) { try { s.destroy(); } catch { /* opsional */ } }
      });
    },
  };
}

function findFree(start) {
  return new Promise((resolve) => {
    const net = require('net');
    const srv = net.createServer();
    srv.once('error', () => resolve(findFree(start + 1)));
    srv.once('listening', () => srv.close(() => resolve(start)));
    srv.listen(start, '127.0.0.1');
  });
}

/**
 * WebSocket minimal (RFC 6455) untuk mengirim frame JPEG.
 * Hanya menerima koneksi dengan token valid; tidak ada perintah masuk.
 */
function attachFrameSocket(server, { token, getFrames }) {
  const clients = new Set();

  server.on('upgrade', (req, socket) => {
    let u;
    try {
      u = parseRequestUrl(req);
    } catch {
      socket.destroy();
      return;
    }
    if (u.pathname !== '/frames') { socket.destroy(); return; }
    if (u.searchParams.get('t') !== token) { socket.destroy(); return; }

    const key = req.headers['sec-websocket-key'];
    if (!key) { socket.destroy(); return; }
    const accept = crypto2.createHash('sha1')
      .update(key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');

    socket.write(
      'HTTP/1.1 101 Switching Protocols\r\n'
      + 'Upgrade: websocket\r\n'
      + 'Connection: Upgrade\r\n'
      + `Sec-WebSocket-Accept: ${accept}\r\n\r\n`,
    );
    socket.setNoDelay(true);
    clients.add(socket);

    const cleanup = () => clients.delete(socket);
    socket.on('close', cleanup);
    socket.on('error', cleanup);
    socket.on('data', () => { /* abaikan input; kanal satu arah */ });
  });

  /** Kirim satu frame (buffer JPEG) ke semua klien. */
  return {
    broadcast(buf) {
      if (!clients.size) return;
      const header = frameHeader(buf.length);
      const packet = Buffer.concat([header, buf]);
      for (const c of clients) {
        try { c.write(packet); } catch { clients.delete(c); }
      }
    },
    get clientCount() { return clients.size; },
    closeAll() { for (const c of clients) { try { c.destroy(); } catch { /* opsional */ } } },
  };
}

/** Header frame WebSocket (opcode binary, tanpa masking dari server). */
function frameHeader(len) {
  if (len < 126) return Buffer.from([0x82, len]);
  if (len < 65536) {
    const b = Buffer.alloc(4);
    b[0] = 0x82; b[1] = 126; b.writeUInt16BE(len, 2);
    return b;
  }
  const b = Buffer.alloc(10);
  b[0] = 0x82; b[1] = 127; b.writeBigUInt64BE(BigInt(len), 2);
  return b;
}

module.exports = { startServer, attachFrameSocket };
